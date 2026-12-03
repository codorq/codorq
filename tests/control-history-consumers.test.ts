import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { computeAttention } from '../src/core/attention.js'
import { createTestMemoryDbWithConfig } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'
import type { PostgresConfig } from '../src/config.js'

process.env.NODE_ENV = 'test'

// These are real writer -> real consumer regressions, not mocked history responses. PostgreSQL
// must use an explicitly admitted private database; no localhost/shared-runtime fallback or skip.
// The fixture helper additionally creates and cleans a unique schema per case. Run serially with
// private HOME/TMPDIR/CODORQ_DIR and no shared socket (see the task's source-only run proposal).
async function fixture(engine: 'sqlite' | 'postgres') {
  let postgres: PostgresConfig | undefined
  if (engine === 'postgres') {
    const url = process.env.CODORQ_CONTROL_HISTORY_TEST_PG_URL
    assert.ok(url, 'Postgres coverage requires an explicitly admitted private test database')
    const parsed = new URL(url)
    assert.match(parsed.protocol, /^postgres(?:ql)?:$/)
    assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname), 'private loopback test server only')
    assert.match(parsed.pathname, /^\/codorq_86d_test_[a-z0-9_]+$/, 'refuse shared/default/runtime database')
    postgres = { url, host: parsed.hostname, port: Number(parsed.port || 5432), database: parsed.pathname.slice(1), ssl: false }
  }
  const root = mkdtempSync(join(tmpdir(), 'control-history-86d-'))
  const { db, config } = await createTestMemoryDbWithConfig({
    dbEngine: engine, dataDir: root, dbPath: ':memory:',
    ...(postgres ? { postgres } : {}),
    events: { enabled: false, dir: join(root, 'events') }
  }).catch(error => { rmSync(root, { recursive: true, force: true }); throw error })
  const calls: string[][] = []
  const options = partialServiceOptions({
    dataDir: root, namespace: 'work', redactSensitive: false,
    semantic: { enabled: false }, schedulerDisabled: true, backgroundTimersDisabled: true,
    startupSweepsDisabled: true, autoContinueDisabled: true, agentWorktree: { enabled: false },
    channelSocketPath: join(root, 'absent-channel.sock'), hostMachineIdReader: () => 'fixture-host',
    processLister: () => [], processStartTimeReader: () => null,
    tmuxRunner: args => { calls.push([...args]); return { status: 1, stdout: '', stderr: 'fixture has no terminal' } }
  })
  const services: MemoryService[] = []
  const newService = () => {
    const service = new MemoryService(db, options)
    services.push(service)
    return service
  }
  const service = newService()
  const workspaceId = 'ws-control-history'
  try {
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Control history', paths: [root], primaryPath: root })
    if (engine === 'postgres') {
      const current = await db.getAdapter().requirePostgres().query('SELECT current_database() AS db, current_schema() AS schema')
      assert.match(current.rows[0].db, /^codorq_86d_test_/)
      assert.equal(current.rows[0].schema, config.postgres.schema, 'real queries use this case-owned schema')
    }
  } catch (error) {
    try { await service.close(); await db.close() } finally { rmSync(root, { recursive: true, force: true }) }
    throw error
  }
  const dbRows = async (topic: string) => {
    const sql = 'SELECT id, content, metadata_json FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE title = $1 OR id = $2) ORDER BY id'
    return engine === 'postgres'
      ? (await db.getAdapter().requirePostgres().query(sql, [topic, topic])).rows
      : db.getAdapter().requireSqlite().prepare(sql.replace('$1', '?').replace('$2', '?')).all(topic, topic) as Array<{ id: number; content: string; metadata_json: string }>
  }
  const noMirror = () => {
    const dir = join(root, 'channel-events')
    // No channel server is started by this fixture. Check actual persisted files, not a stubbed
    // listChannelHistory response: the positive assertion must still fail on the old PG reader.
    let files: string[] = []
    try { files = readdirSync(dir) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    assert.equal(files.filter(name => name.endsWith('.jsonl')).length, 0, 'DB-only producer must not have a file mirror')
  }
  const filePost = (topic: string, message: string, at: string, sender = 'operator', metadata?: Record<string, unknown>) => {
    const dir = join(root, 'channel-events')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${at.slice(0, 10)}.jsonl`)
    let prior = ''
    try { prior = readFileSync(path, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    writeFileSync(path, prior + JSON.stringify({ type: 'message', topic, message, timestamp: at, sender, metadata, messageId: `file-${message}` }) + '\n')
  }
  const post = async (topic: string, message: string, at = new Date().toISOString(), metadata?: Record<string, unknown>, sessionId = topic) => {
    await service.upsertSessionAsync({ id: sessionId, title: topic, agent: 'system', metadata: { workspaceId } })
    await service.addMessageAsync({ sessionId, role: 'system', content: message, timestamp: at, metadata })
  }
  const register = async (role: 'lead' | 'dev', suffix = role) => {
    const agent = await service.registerAgentInstance({
      workspaceId, family: 'claude', roles: [role], sessionId: `history-${suffix}`,
      claimLeadIfMissing: role === 'lead', metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: agent.sessionId! })
    return agent
  }
  const close = async () => {
    try {
      for (const instance of services) await instance.close()
      assert.equal(calls.some(args => ['send-keys', 'paste-buffer', 'load-buffer', 'set-buffer'].includes(args[0])), false, 'no native input even in fixtures')
    } finally { await db.close(); rmSync(root, { recursive: true, force: true }) }
  }
  return { service, db, newService, workspaceId, root, options, dbRows, noMirror, filePost, post, register, close }
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: full history joins title/id, keeps metadata/DB ids, numeric ties, limits and optional file posts`, async () => {
    const f = await fixture(engine)
    try {
      const topic = `workspace/${f.workspaceId}/instructions`
      const at = new Date().toISOString()
      assert.deepEqual(await f.service.listChannelHistoryAsync(topic), [])
      // Enough same-time rows to cross the lexical db:9/db:10 boundary. No dedupe is allowed
      // within a DB-only result, and the final requested window must use numeric SQL id order.
      for (let i = 0; i < 12; i++) await f.post(topic, `row ${i}`, at, { index: i, nested: { keep: true } }, `aliased-${i}`)
      await f.service.upsertSessionAsync({ id: topic, title: 'Title is not the topic', agent: 'system' })
      await f.service.addMessageAsync({ sessionId: topic, role: 'system', content: 'by session id', timestamp: at, metadata: { index: 12 } })
      const raw = await f.dbRows(topic)
      assert.equal(raw.length, 13, 'actual messages exist before the consumer assertion')
      f.noMirror()
      const rows = await f.service.listChannelHistoryAsync(topic, 4)
      assert.deepEqual(rows.map(row => row.message), ['by session id', 'row 11', 'row 10', 'row 9'])
      assert.deepEqual(rows.map(row => row.messageId), raw.slice(-4).reverse().map(row => `db:${row.id}`))
      assert.equal(rows[0].timestamp, at, 'PG Date normalizes to the same ISO shape as SQLite')
      assert.deepEqual(rows[1].metadata?.nested, { keep: true })
      assert.deepEqual(await f.service.listChannelHistoryAsync(topic, 0), [])
      const noFiles = new MemoryService(f.db, { ...f.options, dataDir: undefined })
      try { assert.deepEqual(await noFiles.listChannelHistoryAsync(topic, 4), rows) } finally { await noFiles.close() }
      f.filePost(topic, 'file-only operator', new Date(Date.parse(at) + 1000).toISOString())
      f.filePost(topic, 'by session id', at, 'system', { index: 12 })
      const mixed = await f.service.listChannelHistoryAsync(topic, 4)
      assert.deepEqual(mixed.map(row => row.message), ['file-only operator', 'by session id', 'row 11', 'row 10'])
      assert.equal(mixed[1].messageId, `db:${raw.at(-1)!.id}`, 'existing display dedupe retains DB identity on a time tie')
      const fileTopic = `workspace/${f.workspaceId}/human`
      f.filePost(fileTopic, 'no DB row for this post', at)
      assert.equal((await f.service.listChannelHistoryAsync(fileTopic))[0].message, 'no DB row for this post')
      if (engine === 'postgres') assert.equal(f.service.listChannelHistory(topic).some(row => row.message === 'row 11'), false, 'sync compatibility remains explicitly mirror-only on PG')
    } finally { await f.close() }
  })

  test(`${engine}: C1 real DB instruction reaches attention without a mirror; assignment, expiry and foreign scope stay excluded`, async () => {
    const f = await fixture(engine)
    try {
      const topic = `workspace/${f.workspaceId}/instructions`
      await f.post(topic, 'Read authoritative instruction', undefined, { type: 'instruction' })
      await f.post(topic, 'Assignment bookkeeping', undefined, { kind: 'assignment' })
      await f.post(topic, 'Expired instruction', new Date(Date.now() - 31 * 60_000).toISOString())
      await f.post('workspace/other/instructions', 'Foreign instruction')
      assert.ok((await f.dbRows(topic)).some(row => row.content === 'Read authoritative instruction'))
      f.noMirror()
      const mentions = async () => (await computeAttention({ service: f.service }, { workspaceId: f.workspaceId })).signals.filter(row => row.category === 'unread_mention')
      assert.deepEqual((await mentions()).map(row => row.reason), ['Instruction posted: "Read authoritative instruction..."'])
      f.filePost(topic, 'File-only operator', new Date().toISOString())
      assert.ok((await mentions()).some(row => row.reason.includes('File-only operator')))
    } finally { await f.close() }
  })

  test(`${engine}: a failed database read propagates even when optional file history exists`, async ctx => {
    const f = await fixture(engine)
    try {
      const topic = `workspace/${f.workspaceId}/instructions`
      f.filePost(topic, 'Available mirror is not a DB success', new Date().toISOString())
      const failure = new Error('fixture DB read failure')
      if (engine === 'postgres') ctx.mock.method(f.db.getAdapter().requirePostgres(), 'query', async () => { throw failure })
      else ctx.mock.method(f.db.getAdapter().requireSqlite(), 'prepare', () => { throw failure })
      await assert.rejects(f.service.listChannelHistoryAsync(topic), error => error === failure)
    } finally { ctx.mock.restoreAll(); await f.close() }
  })

  test(`${engine}: C2 actual assignment reaches my-work attention with its metadata and independent inbox frontier`, async () => {
    const f = await fixture(engine)
    try {
      const dev = await f.register('dev')
      const task = await f.service.createTaskAsync({
        listId: `work::workspace-${f.workspaceId}`, title: 'Authoritative assignment', status: 'ready',
        metadata: { assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
      })
      const topic = `workspace/${f.workspaceId}/instructions`
      const assignment = (await f.dbRows(topic)).find(row => JSON.parse(row.metadata_json).kind === 'assignment')
      assert.ok(assignment, 'real assignment producer wrote the messages table')
      f.noMirror()
      await f.post(topic, 'Wrong recipient', undefined, { type: 'instruction', audience: [{ type: 'agent', agentId: 'other' }] })
      await f.post(topic, 'Expired targeted', new Date(Date.now() - 25 * 3600_000).toISOString(), { type: 'instruction', audience: [{ type: 'agent', agentId: dev.id }] })
      await f.post(topic, 'Six-hour targeted', new Date(Date.now() - 6 * 3600_000).toISOString(), { type: 'instruction', audience: [{ type: 'agent', agentId: dev.id }] })
      const recipient = f.service.withMcpSession('history-checkin', undefined, dev.sessionId!)
      const read = () => recipient.workspaceMyWork(f.workspaceId, dev.id, 20, { detail: 'full', cursor: 'full' })
      const first = await read()
      assert.ok(first.ok, JSON.stringify(first))
      const notice = first.channelAttention.find(row => row.metadata?.kind === 'assignment' && row.metadata?.taskId === task.id)
      assert.equal(notice?.messageId, `db:${assignment.id}`, 'my-work reads actual DB notice with its identity')
      assert.equal(notice?.metadata?.assignedAgentId, dev.id)
      assert.equal(first.channelAttention.some(row => ['Wrong recipient', 'Expired targeted'].includes(row.message)), false)
      assert.ok(first.channelAttention.some(row => row.message === 'Six-hour targeted'), 'targeted instructions keep their 24h window')
      assert.ok(first.inbox?.items.some(row => row.id === `db:${assignment.id}`), 'delivery frontier remains independently DB-backed')
      const second = await read()
      assert.ok(second.ok)
      assert.deepEqual(second.inbox?.acknowledged, first.inbox?.acknowledged, 'display sampling acknowledges nothing')
      f.filePost(topic, 'File-only check-in instruction', new Date().toISOString(), 'operator', { type: 'instruction', audience: [{ type: 'agent', agentId: dev.id }] })
      const mixed = await read()
      assert.ok(mixed.ok)
      assert.ok(mixed.channelAttention.some(row => row.message === 'File-only check-in instruction'))
    } finally { await f.close() }
  })

  test(`${engine}: C3 actual unowned pending-wake escalation survives service replacement and the claim cooldown`, async ctx => {
    const f = await fixture(engine)
    try {
      const agent = await f.register('dev')
      const topic = `workspace/${f.workspaceId}/lead`
      const input = { workspaceId: f.workspaceId, agent, target: 'fixture:0.1', taskId: 'missing-task', prompt: 'codorq-wake: check-in' }
      await (f.service as any).escalateUnownedPendingWakeAsync(input)
      const notices = async () => (await f.dbRows(topic)).filter(row => JSON.parse(row.metadata_json).kind === 'pending_wake_owner_unverified')
      assert.equal((await notices()).length, 1, 'real guarded producer committed an escalation')
      f.noMirror()
      ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31_000 })
      const replacement = f.newService()
      await (replacement as any).escalateUnownedPendingWakeAsync(input)
      assert.equal((await notices()).length, 1, 'durable same-signature history prevents a duplicate after 30 seconds')
      await (replacement as any).escalateUnownedPendingWakeAsync({ ...input, target: 'fixture:0.2' })
      assert.equal((await notices()).length, 2, 'different recipient binding/target remains a new escalation')
      // Fixture-only durable recipient replacement; no rebind/registration authority is bypassed
      // by the production change. The consumer below gets the actual new stored session value.
      await f.service.upsertSessionAsync({ id: 'replacement-session', title: 'replacement', agent: 'system' })
      if (engine === 'postgres') await f.db.getAdapter().requirePostgres().query('UPDATE agent_instances SET session_id = $1 WHERE id = $2', ['replacement-session', agent.id])
      else f.db.getAdapter().requireSqlite().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('replacement-session', agent.id)
      const changed = await f.service.getAgentInstanceByIdAsync(agent.id)
      assert.ok(changed)
      await (replacement as any).escalateUnownedPendingWakeAsync({ ...input, agent: changed, target: 'fixture:0.2' })
      assert.equal((await notices()).length, 3, 'different session is not suppressed by the old signature')
      f.noMirror()
    } finally { ctx.mock.timers.reset(); await f.close() }
  })

  test(`${engine}: C4 a DB-only addressed instruction changes the real lead fingerprint once; churn and stale/foreign messages do not`, async () => {
    const f = await fixture(engine)
    try {
      const lead = await f.register('lead')
      const fingerprint = () => (f.service as any).computeLeadWakeFingerprint(f.workspaceId, lead, 'fixed-cause') as Promise<string>
      const before = await fingerprint()
      const topic = `workspace/${f.workspaceId}/instructions`
      await f.post(topic, 'Lead action required', undefined, { type: 'instruction', audience: [{ type: 'agent', agentId: lead.id }] })
      assert.ok((await f.dbRows(topic)).some(row => row.content === 'Lead action required'))
      f.noMirror()
      const addressed = await fingerprint()
      assert.notEqual(addressed, before, 'DB producer must change the actual cause/attention fingerprint')
      assert.deepEqual(JSON.parse(addressed).attention.map((row: { message: string }) => row.message), ['Lead action required'])
      assert.equal(await fingerprint(), addressed, 'unchanged history remains stable')
      for (const suffix of ['tasks', 'lead', 'role/lead']) await f.post(`workspace/${f.workspaceId}/${suffix}`, 'Unrelated churn')
      await f.post(topic, 'Not this lead', undefined, { type: 'instruction', audience: [{ type: 'agent', agentId: 'other' }] })
      await f.post(topic, 'Too old', new Date(Date.now() - 25 * 3600_000).toISOString(), { type: 'instruction' })
      await f.post(`workspace/${f.workspaceId}/human`, 'Old general', new Date(Date.now() - 5 * 3600_000).toISOString())
      assert.equal(await fingerprint(), addressed, 'same audience/freshness and cause exclusions remain in force')
      f.filePost(`workspace/${f.workspaceId}/human`, 'File-only operator action', new Date().toISOString())
      const mixed = await fingerprint()
      assert.notEqual(mixed, addressed)
      assert.equal(await fingerprint(), mixed)
      assert.notEqual(await (f.service as any).computeLeadWakeFingerprint(f.workspaceId, lead, 'new-cause'), mixed, 'cause changes remain part of the fingerprint')
    } finally { await f.close() }
  })

  test(`${engine}: C5 real scheduler refusals raise only the third zero-delivery cycle; sent resets it`, async () => {
    const f = await fixture(engine)
    try {
      const agent = await f.register('dev')
      const task = await f.service.createTaskAsync({
        listId: `work::workspace-${f.workspaceId}`, title: 'Assigned refused work', status: 'ready',
        metadata: { assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
      })
      const topic = `workspace/${f.workspaceId}/scheduler`
      const record = async (kind: 'skipped' | 'sent' | 'held', taskId = task.id) => (f.service as any).recordSchedulerWakeAsync({
        workspaceId: f.workspaceId, kind, title: task.title, agent, taskId, target: 'fixture:0.1', reason: 'fixture-refused-no-native-input'
      })
      const zeroDelivery = async () => (await (f.service as any).detectLeadActionStallAsync(f.workspaceId)).reasons.some((reason: string) => reason.startsWith('sustained zero-delivery wake cycles:'))
      await record('skipped', 'unrelated-task')
      await record('held')
      for (let i = 0; i < 3; i++) assert.equal(await zeroDelivery(), false, 'unrelated tasks and held outcomes do not count')
      for (let i = 0; i < 3; i++) {
        await record('skipped')
        const raw = await f.dbRows(topic)
        assert.ok(raw.some(row => JSON.parse(row.metadata_json).taskId === task.id && JSON.parse(row.metadata_json).kind === 'scheduler_wake_skipped'))
        f.noMirror()
        assert.equal(await zeroDelivery(), i === 2, `zero-delivery predicate after cycle ${i + 1}`)
      }
      await record('sent')
      assert.equal(await zeroDelivery(), false, 'an actual durable send clears the streak')
      assert.equal((f.service as any).fleetZeroDeliveryStreak.has(`${f.workspaceId}::fleet-zero-delivery`), false)
      f.noMirror()
    } finally { await f.close() }
  })
}
