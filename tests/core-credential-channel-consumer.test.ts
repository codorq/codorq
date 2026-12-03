import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Command } from 'commander'
import { CoreEffectConsumer } from '../src/channel/core-effect-consumer.js'
import { consumePrivateCoreEffectDescriptors, registerPrivateCoreEffectCommand } from '../src/channel/core-effect-command.js'
import { OwnedCoreTools } from '../src/core/credentials/owned-tools.js'
import { readCommittedCoreChannelIntent, type CommittedCoreChannelRow } from '../src/core/credentials/channel-store.js'
import { CoreChannelOutbox, stageCoreChannelIntent } from '../src/core/credentials/outbox.js'
import { PostgresCredentialStore } from '../src/core/credentials/postgres-store.js'
import { credentialDigest } from '../src/core/credentials/authority.js'
import { canonicalHash } from '../src/core/credentials/canonical-json.js'
import { createPrivateDirectory, writePrivateCredential } from '../src/core/credentials/private-files.js'
import { readPrivateCoreHostPolicy, readPrivateOperatorConfig, type PrivateOperatorConfig } from '../src/core/credentials/private-issuer.js'
import { readLegacyIdentityPolicy } from '../src/core/credentials/legacy-context.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'
import { PrivateCoreEffectWorker, createPrivateCoreEffectWorker, createPrivateCoreEffectDrain, type PrivateCoreEffectWorkerConfig } from '../src/channel/core-effect-worker.js'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'

// Fake SQL and owner-private regular files only. No PG connection, child,
// service, socket, FIFO, native client or process inspection in these fixtures.
const principal: CorePrincipal = { credentialId: 'synthetic-credential', credentialExpiresAt: Date.now() + 60000, roleCeiling: ['dev'], actor: { installationId: 'installation-a', workspaceId: 'workspace-a', namespace: 'work', agentId: 'actor-a', runtimeSessionId: 'session-a', family: 'codex', generation: 1, mode: 'core-credential' }, scopes: ['channel:write', 'channel:read'], roles: ['dev'], transportId: 'transport-a', bindingGeneration: 1 }
type CanonicalRow = CommittedCoreChannelRow & { sequence: string; canonical_hash: string; topic: string; intent_queued_at: string }
type OutboxRow = CommittedCoreChannelRow & { state: string; attempts: number; attempt_id?: string }

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'core-consumer-owned-'))
  const journal = join(directory, 'journal')
  createPrivateDirectory(journal)
  const outbox = new Map<string, OutboxRow>()
  const messages = new Map<string, CanonicalRow>()
  const log: string[] = []
  let active = false
  let sequence = 0
  let loseCommit = false
  let failInsert = false
  let hostGeneration = 1
  let changeAfterLoad = false
  const result = (rows: any[] = []) => ({ rows, rowCount: rows.length })
  const pool = {
    query: async (sql: string, args: any[]) => {
      assert.equal(active, false, 'journal reload has no SQL lease')
      assert.match(sql, /^SELECT id, installation_id/)
      const row = outbox.get(args[1])
      return result(row && row.installation_id === args[0] ? [structuredClone(row)] : [])
    },
    connect: async () => {
      let stagedOutbox = structuredClone(outbox)
      let stagedMessages = structuredClone(messages)
      let loadedIntent = false
      return { query: async (sql: string, args: any[] = []) => {
        log.push(sql)
        if (sql === 'BEGIN ISOLATION LEVEL READ COMMITTED' || sql === 'BEGIN') { active = true; return result() }
        if (sql === 'ROLLBACK') { active = false; return result() }
        if (sql === 'COMMIT') {
          outbox.clear(); for (const [key, value] of stagedOutbox) outbox.set(key, value)
          messages.clear(); for (const [key, value] of stagedMessages) messages.set(key, value)
          active = false
          if (changeAfterLoad && loadedIntent) { hostGeneration++; changeAfterLoad = false }
          if (loseCommit && stagedMessages.size) { loseCommit = false; throw new Error('synthetic secret COMMIT diagnostic') }
          return result()
        }
        if (sql.includes("set_config('statement_timeout'")) return { rows: [{ configured_ms: '1000' }], rowCount: 1 }
        if (sql.startsWith('SELECT format')) return result([{ format: 1, minimum_reader: 1, restore_generation: 1 }])
        if (sql.startsWith('INSERT INTO core_auth_audit')) return result()
        if (sql.startsWith('INSERT INTO core_auth_outbox (')) {
          stagedOutbox.set(args[0], { id: args[0], installation_id: args[1], workspace_id: args[2], namespace: args[3], actor_id: args[4], actor_generation: args[5], credential_id: args[6], payload: JSON.parse(args[7]), content_hash: args[8], state: 'queued', attempts: 0 })
          return result()
        }
        if (sql.startsWith('SELECT id, payload')) return result([...stagedOutbox.values()].filter(row => row.installation_id === args[0] && (!args[1] || row.id === args[1]) && ['queued', 'failed'].includes(row.state)).slice(0, 1))
        if (sql.startsWith("UPDATE core_auth_outbox SET state = 'in_flight'")) {
          const row = stagedOutbox.get(args[0])!
          row.state = 'in_flight'; row.attempt_id = args[1]; row.attempts++
          return result()
        }
        if (sql.startsWith('UPDATE core_auth_outbox SET state = $3')) {
          const row = stagedOutbox.get(args[1])
          if (!row || row.installation_id !== args[0] || row.attempt_id !== args[6]) return result()
          row.state = args[2]
          return result([{ id: row.id }])
        }
        if (sql.startsWith('INSERT INTO core_auth_outbox_attempts') || sql.startsWith('UPDATE core_auth_outbox_attempts')) return result()
        if (sql.startsWith('SELECT id, installation_id')) {
          if (sql.endsWith('FOR SHARE')) assert.equal(active, true)
          else loadedIntent = true
          const row = stagedOutbox.get(args[1])
          return result(row && row.installation_id === args[0] ? [structuredClone(row)] : [])
        }
        if (sql.startsWith('INSERT INTO core_auth_channel_messages')) {
          assert.ok(readdirSync(journal).some(name => name.endsWith('.json')), 'journal is durable before canonical transaction')
          if (failInsert) throw new Error('synthetic insert secret diagnostic')
          if (!stagedMessages.has(args[0])) stagedMessages.set(args[0], { ...stagedOutbox.get(args[0])!, sequence: String(++sequence), installation_id: args[1], workspace_id: args[2], namespace: args[3], actor_id: args[4], topic: args[5], intent_queued_at: args[6], payload: JSON.parse(args[7]), content_hash: args[8], canonical_hash: args[8] })
          return result()
        }
        if (sql.startsWith('SELECT payload, content_hash, workspace_id')) {
          const row = stagedMessages.get(args[1])
          return result(row && row.installation_id === args[0] ? [structuredClone(row)] : [])
        }
        if (sql.startsWith('SELECT c.sequence')) {
          assert.match(sql, /o.installation_id = c.installation_id/)
          assert.match(sql, /o.namespace = c.namespace AND o.actor_id = c.actor_id/)
          return result([...stagedMessages.values()].filter(row => row.installation_id === args[0] && row.workspace_id === args[1] && row.namespace === args[2] && (!args[3] || row.topic === args[3]) && (!args[4] || BigInt(row.sequence) < BigInt(args[4])) && (!args[5] || row.intent_queued_at < args[5])).sort((a, b) => Number(b.sequence) - Number(a.sequence)).slice(0, args[6]).map(row => ({ ...structuredClone(row), content_hash: stagedOutbox.get(row.id)!.content_hash })))
        }
        throw new Error('unexpected injected SQL')
      }, release: () => { assert.equal(active, false) } }
    }
  }
  const store = new PostgresCredentialStore(pool as any, principal.actor.installationId, 1, () => hostGeneration)
  const consumer = new CoreEffectConsumer(store, journal)
  const tools = new OwnedCoreTools()
  return { directory, journal, consumer, outbox, messages, log, pool: pool as any,
    stage: (caller = principal, metadata?: Record<string, unknown>) => store.transaction(tx => stageCoreChannelIntent(tx, caller, { topic: `workspace/${caller.actor.workspaceId}/lead`, message: 'synthetic message', metadata }), 'request'),
    read: (args: Record<string, unknown> = {}, caller = principal) => store.transaction(tx => tools.execute(tx, caller, 'channel_read', args) as Promise<any>, 'request'),
    changeHostGeneration: () => { hostGeneration++ },
    changeHostAfterLoad: () => { changeAfterLoad = true },
    loseCommit: () => { loseCommit = true }, failInsert: (value: boolean) => { failInsert = value } }
}

test('consumer requires an external generation fence and refuses a changed host before journal or publication', async () => {
  assert.throws(() => new CoreEffectConsumer(new PostgresCredentialStore({} as any, 'installation-a'), '/unused'), /core_effect_delivery_unverified/)
  const f = fixture()
  const queued = await f.stage()
  f.changeHostGeneration()
  await assert.rejects(f.consumer.consume(queued.effectId), /core_effect_delivery_unverified/)
  assert.equal(f.messages.size, 0); assert.equal(readdirSync(f.journal).length, 0)
  const later = fixture()
  const intent = await later.stage()
  later.changeHostAfterLoad()
  await assert.rejects(later.consumer.consume(intent.effectId), /core_effect_delivery_unverified/)
  assert.equal(later.messages.size, 0)
  assert.equal(readdirSync(later.journal).filter(name => name.endsWith('.json')).length, 1, 'prior authorized journal alone is not a publication ACK')
})

test('committed authorized intent becomes one canonical message; user metadata cannot replace verified author', async () => {
  const f = fixture()
  const queued = await f.stage(principal, { sender: 'forged-author', provenance: { authorAgentId: 'forged-author' }, capability: 'synthetic secret' })
  assert.equal(queued.persisted, false)
  assert.equal((await f.read()).count, 0)
  const ack = await f.consumer.consume(queued.effectId)
  assert.equal(ack.persisted, true); assert.equal(ack.delivered, false)
  assert.deepEqual(await f.consumer.consume(queued.effectId), ack)
  assert.equal(f.messages.size, 1)
  assert.equal(readdirSync(f.journal).filter(name => name.endsWith('.json')).length, 1)
  const read = await f.read()
  assert.equal(read.messages[0].sender, principal.actor.agentId)
  assert.equal(read.messages[0].provenance.authorAgentId, principal.actor.agentId)
  assert.equal(read.messages[0].metadata.sender, 'forged-author')
  assert.equal(read.messages[0].metadata.capability, '[REDACTED]')
  assert.equal(JSON.stringify(read).includes(principal.credentialId), false)
  assert.equal(read.messages[0].persisted, true); assert.equal(read.messages[0].delivered, false)
})

test('lost COMMIT ACK and publication rollback never acknowledge persistence; retries retain one logical message', async () => {
  for (const mode of ['commit', 'insert']) {
    const f = fixture()
    const queued = await f.stage()
    if (mode === 'commit') f.loseCommit(); else f.failInsert(true)
    await assert.rejects(f.consumer.consume(queued.effectId), /^Error: core_effect_delivery_unverified$/)
    assert.equal(f.messages.size, mode === 'commit' ? 1 : 0)
    assert.equal(readdirSync(f.journal).filter(name => name.endsWith('.json')).length, 1)
    f.failInsert(false)
    assert.equal((await f.consumer.consume(queued.effectId)).persisted, true)
    assert.equal(f.messages.size, 1)
  }
})

test('committed intent integrity includes immutable ownership columns, not only payload hash', async () => {
  for (const field of ['installation_id', 'workspace_id', 'namespace', 'actor_id', 'actor_generation', 'credential_id', 'id'] as const) {
    const f = fixture()
    const queued = await f.stage()
    const row = f.outbox.get(queued.effectId)!
    Object.assign(row, { [field]: field === 'actor_generation' ? 9 : 'foreign' })
    assert.throws(() => readCommittedCoreChannelIntent(row, principal.actor.installationId), /scope_denied/)
    await assert.rejects(f.consumer.consume(queued.effectId), /core_effect_delivery_unverified/)
    assert.equal(f.messages.size, 0); assert.equal(readdirSync(f.journal).length, 0)
  }
  const f = fixture()
  const queued = await f.stage()
  const payload = f.outbox.get(queued.effectId)!.payload as any
  payload.message = 'tampered'
  await assert.rejects(f.consumer.consume(queued.effectId), /core_effect_delivery_unverified/)
  assert.equal(f.messages.size, 0)
})

test('canonical channel pages are bounded and cursor is tied to installation/workspace/namespace/filter', async () => {
  const f = fixture()
  for (let index = 0; index < 7; index++) await f.consumer.consume((await f.stage()).effectId)
  const other = { ...principal, actor: { ...principal.actor, workspaceId: 'workspace-b' } }
  await f.consumer.consume((await f.stage(other)).effectId)
  const otherNamespace = { ...principal, actor: { ...principal.actor, namespace: 'private-other' } }
  await f.consumer.consume((await f.stage(otherNamespace)).effectId)
  const page = await f.read({ limit: 200 })
  assert.equal(page.count, 5); assert.equal(page.pageSize, 5); assert.equal(page.hasMore, true)
  const next = await f.read({ cursor: page.nextCursor })
  assert.equal(next.count, 2); assert.equal(next.hasMore, false); assert.equal(next.nextCursor, null)
  assert.equal(new Set([...page.messages, ...next.messages].map(row => row.messageId)).size, 7)
  for (const args of [{ cursor: page.nextCursor, topic: 'workspace/workspace-a/lead' }, { cursor: '%%%invalid' }, { cursor: page.nextCursor, before: '2026-01-01T00:00:00.000Z' }, { workspaceId: 'workspace-b' }, { namespace: 'private-other' }, { topic: 'workspace/workspace-b/lead' }, { topic: 'workspace/workspace-a/../lead' }, { limit: 201 }, { projectPath: '/foreign' }]) await assert.rejects(f.read(args), /scope_denied/)
  await assert.rejects(f.read({ cursor: page.nextCursor }, other), /scope_denied/)
  await assert.rejects(f.read({ cursor: page.nextCursor }, otherNamespace), /scope_denied/)
  await assert.rejects(f.read({}, { ...principal, scopes: ['channel:write'] }), /scope_denied/)
  const row = [...f.messages.values()][0]
  row.canonical_hash = '0'.repeat(64)
  await assert.rejects(f.read({ cursor: page.nextCursor }), /scope_denied/)
})

const capability = 'X'.repeat(43)
const privatePostgres = { host: 'synthetic.invalid', port: 1, database: 'synthetic-db', user: 'synthetic-user', password: 'synthetic-private-password', schema: 'synthetic_schema', ssl: false, sslRejectUnauthorized: true }
const config: PrivateOperatorConfig = { installationId: principal.actor.installationId, issuerId: 'synthetic-issuer', capabilityHash: credentialDigest(capability), credentialDirectory: '/unused-private-fixture', serverUrl: 'http://127.0.0.1:1' }
function descriptors(directory: string, request: unknown = { operation: 'consume-effect', installationId: config.installationId, capability, postgres: privatePostgres }, effect: unknown = { effectId: '11111111-1111-4111-8111-111111111111' }) {
  const paths = ['request.json', 'effect.json', 'receipt.json'].map(name => join(directory, name))
  for (const [index, value] of [request, effect].entries()) writeFileSync(paths[index], JSON.stringify(value), { mode: 0o600, flag: 'wx' })
  const fds = [openSync(paths[0], constants.O_RDONLY), openSync(paths[1], constants.O_RDONLY), openSync(paths[2], constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)]
  return { requestFd: fds[0], effectFd: fds[1], receiptFd: fds[2], paths, assertClosed: () => { for (const fd of fds) assert.throws(() => fstatSync(fd), { code: 'EBADF' }) } }
}

test('private authorization and separate effect-ID descriptors precede backend; private receipt follows backend closure', async () => {
  const f = fixture()
  const queued = await f.stage()
  const d = descriptors(f.directory, undefined, { effectId: queued.effectId })
  let closed = false
  await consumePrivateCoreEffectDescriptors({ ...d, config, open: async authorization => { assert.deepEqual(authorization.postgres, privatePostgres); return { consume: async id => { assert.equal(readFileSync(d.paths[2], 'utf8'), ''); return f.consumer.consume(id) }, close: async () => { assert.equal(readFileSync(d.paths[2], 'utf8'), ''); closed = true } } } })
  assert.equal(closed, true); d.assertClosed()
  const ack = JSON.parse(readFileSync(d.paths[2], 'utf8'))
  assert.equal(ack.effectId, queued.effectId); assert.equal(ack.persisted, true); assert.equal(ack.delivered, false)
  assert.deepEqual(Object.keys(ack).sort(), ['contentHash', 'delivered', 'effectId', 'persisted'])
})

test('forged startup, payload-bearing effect IPC and backend/receipt failure disclose no success', async () => {
  for (const mode of ['auth', 'scope', 'route', 'payload', 'permissions', 'nonempty-receipt', 'consume', 'close', 'ack']) {
    const directory = mkdtempSync(join(tmpdir(), 'core-descriptor-refusal-'))
    const request = { operation: 'consume-effect', installationId: config.installationId, capability: mode === 'auth' ? 'Y'.repeat(43) : capability, ...(mode === 'route' ? {} : { postgres: privatePostgres }), ...(mode === 'scope' ? { workspaceId: 'foreign' } : {}) }
    const effect = { effectId: '11111111-1111-4111-8111-111111111111', ...(mode === 'payload' ? { message: 'forged content' } : {}) }
    const d = descriptors(directory, request, effect)
    if (mode === 'permissions') chmodSync(d.paths[0], 0o644)
    if (mode === 'nonempty-receipt') writeFileSync(d.paths[2], 'existing receipt')
    let opened = false
    let closed = false
    await assert.rejects(consumePrivateCoreEffectDescriptors({ ...d, config, open: async () => {
      opened = true
      return { consume: async () => {
        if (mode === 'consume') throw new Error('synthetic secret SQL diagnostic')
        return { effectId: effect.effectId, contentHash: canonicalHash({ synthetic: true }), persisted: true, delivered: mode === 'ack' }
      }, close: async () => { closed = true; if (mode === 'close') throw new Error('synthetic secret closure diagnostic') } }
    } }), /^Error: core_effect_delivery_unverified$/)
    assert.equal(opened, !['auth', 'scope', 'route', 'payload', 'permissions', 'nonempty-receipt'].includes(mode))
    assert.equal(closed, opened); assert.equal(readFileSync(d.paths[2], 'utf8'), mode === 'nonempty-receipt' ? 'existing receipt' : ''); d.assertClosed()
  }
})

test('disabled private effect command refuses before config, descriptor or backend access', async () => {
  const program = new Command().exitOverride()
  let loaded = false
  registerPrivateCoreEffectCommand(program, { load: () => { loaded = true; throw new Error('must not load') } })
  await assert.rejects(program.parseAsync(['core-effect-consume', '--request-fd', '900', '--effect-fd', '901', '--receipt-fd', '902'], { from: 'user' }), /credential_feature_incomplete/)
  assert.equal(loaded, false)
})

test('required-auth private administration remains available while legacy admission and pending/future/mismatched hosts refuse', () => {
  const root = mkdtempSync(join(tmpdir(), 'core-private-policy-'))
  const dataDir = join(root, 'data'); const hostDir = join(root, 'host'); const credentialDirectory = join(root, 'credentials')
  for (const path of [dataDir, hostDir, credentialDirectory]) createPrivateDirectory(path)
  const authDir = join(dataDir, 'core-auth'); createPrivateDirectory(authDir)
  const hostFenceFile = join(hostDir, 'generation.json')
  const marker = { format: 1, minimumReader: 1, installationId: config.installationId, requireCredentials: true, hostFenceFile }
  const host = { format: 1, minimumReader: 1, installationId: config.installationId, generation: 2, requireCredentials: true, status: 'active' }
  writePrivateCredential(join(authDir, 'reader.json'), marker)
  writePrivateCredential(hostFenceFile, host)
  writePrivateCredential(join(hostDir, 'operator.json'), { ...config, credentialDirectory })
  assert.equal(readPrivateCoreHostPolicy(dataDir).generation, 2)
  assert.equal(readPrivateOperatorConfig(dataDir).installationId, config.installationId)
  assert.throws(() => readLegacyIdentityPolicy(dataDir), /core_credential_required/)
  for (const change of [{ status: 'pending' }, { minimumReader: 2 }, { requireCredentials: false }, { installationId: 'foreign' }]) {
    writePrivateCredential(hostFenceFile, { ...host, ...change })
    assert.throws(() => readPrivateOperatorConfig(dataDir), /enrollment_denied/)
  }
  writePrivateCredential(hostFenceFile, host)
  const policy = readPrivateCoreHostPolicy(dataDir)
  writePrivateCredential(hostFenceFile, { ...host, status: 'pending' })
  assert.throws(policy.readHostGeneration, /enrollment_denied/)
  writePrivateCredential(join(authDir, 'reader.json'), { ...marker, hostFenceFile: join(dataDir, 'inside.json') })
  assert.throws(() => readPrivateCoreHostPolicy(dataDir), /enrollment_denied/)
})

function parentFixture(mode: 'manual' | 'nonzero' | 'signal' | 'forged' | 'timeout' | 'unknown' | 'throw' = 'manual') {
  const root = mkdtempSync(join(tmpdir(), 'core-parent-owned-'))
  const dataDir = join(root, 'data'); const hostHomeDirectory = join(root, 'host'); const attemptsDirectory = join(root, 'attempts')
  for (const path of [dataDir, hostHomeDirectory, attemptsDirectory]) createPrivateDirectory(path)
  const startupFile = join(hostHomeDirectory, 'authorization.json')
  writePrivateCredential(startupFile, { operation: 'consume-effect', installationId: config.installationId, capability, postgres: privatePostgres })
  let approved = 0
  const workerConfig: PrivateCoreEffectWorkerConfig = { operator: config, dataDir, hostHomeDirectory, attemptsDirectory, startupFile,
    nodeExecutable: '/synthetic-approved/node', cliFile: '/synthetic-approved/codorq.js',
    assertApprovedArtifact: () => { approved++ }, timeoutMs: mode === 'timeout' || mode === 'unknown' ? 5 : 1000, terminationGraceMs: 5 }
  const child = new EventEmitter() as any
  child.pid = undefined // No real PID or process is represented by this fake.
  const signals: string[] = []
  child.kill = (signal: string) => { signals.push(signal); if (mode !== 'unknown') child.emit('close', null, signal); return true }
  let launches = 0
  let attempt = ''
  let inherited: number[] = []
  const worker = new PrivateCoreEffectWorker(workerConfig, (executable, args, options) => {
    launches++
    assert.equal(executable, workerConfig.nodeExecutable)
    assert.deepEqual(args, [workerConfig.cliFile, 'core-effect-consume', '--request-fd', '3', '--effect-fd', '4', '--receipt-fd', '5'])
    assert.equal(options.shell, false); assert.equal(options.detached, false)
    assert.deepEqual(Object.keys(options.env!).sort(), ['CODORQ_DIR', 'HOME', 'LANG', 'NODE_ENV', 'TMPDIR'])
    assert.equal(JSON.stringify({ args, env: options.env }).includes(capability), false)
    assert.equal(JSON.stringify({ args, env: options.env }).includes(privatePostgres.password), false)
    const stdio = options.stdio as any[]
    assert.deepEqual(stdio.slice(0, 3), ['ignore', 'ignore', 'ignore'])
    inherited = stdio.slice(3)
    assert.equal(new Set(inherited).size, 3)
    const authorization = JSON.parse(readFileSync(inherited[0], 'utf8'))
    assert.equal(authorization.capability, capability)
    const request = JSON.parse(readFileSync(inherited[1], 'utf8'))
    assert.deepEqual(Object.keys(request), ['effectId'])
    if (mode === 'throw') throw new Error('synthetic secret launcher diagnostic')
    attempt = options.env!.TMPDIR!
    writeFileSync(inherited[2], JSON.stringify({ effectId: request.effectId, contentHash: 'a'.repeat(64), persisted: true, delivered: mode === 'forged' }))
    if (['nonzero', 'signal', 'forged'].includes(mode)) queueMicrotask(() => child.emit('close', mode === 'nonzero' ? 1 : 0, mode === 'signal' ? 'SIGTERM' : null))
    return child
  })
  return { worker, workerConfig, child, signals, attemptsDirectory, startupFile, launches: () => launches, approved: () => approved, attempt: () => attempt,
    assertParentFdsClosed: () => { for (const fd of inherited) assert.throws(() => fstatSync(fd), { code: 'EBADF' }) } }
}

test('parent maps only three private inherited FDs, minimal env and requires close after exit before trusting receipt', async () => {
  const f = parentFixture()
  const effectId = '11111111-1111-4111-8111-111111111111'
  let acknowledged = false
  const delivery = f.worker.deliver(effectId).then(value => { acknowledged = true; return value })
  f.assertParentFdsClosed()
  f.child.emit('exit', 0, null)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(acknowledged, false)
  assert.equal(f.approved(), 2)
  f.child.emit('close', 0, null)
  assert.equal((await delivery).persisted, true)
  assert.equal(acknowledged, true); assert.equal(f.launches(), 1)
  const resource = JSON.parse(readFileSync(join(f.attempt(), 'resource.json'), 'utf8'))
  assert.equal(resource.childClosed, true)
  assert.equal(resource.evidenceScope, 'exact-child')
  assert.equal(resource.descendantClosure, 'unverified')
  assert.equal(Object.hasOwn(resource, 'closed'), false)
  await f.worker.close()
})

test('parent rejects nonzero/signal/forged ACK and launch failure, preserving exact attempts and parent FD closure', async () => {
  for (const mode of ['nonzero', 'signal', 'forged', 'throw'] as const) {
    const f = parentFixture(mode)
    await assert.rejects(f.worker.deliver('11111111-1111-4111-8111-111111111111'), /^Error: core_effect_delivery_unverified$/)
    f.assertParentFdsClosed()
    assert.equal(readdirSync(f.attemptsDirectory).filter(name => name.startsWith('effect-')).length, 1)
    assert.equal(f.launches(), 1); assert.deepEqual(f.signals, [])
    if (mode === 'throw') await assert.rejects(f.worker.close(), /core_effect_delivery_unverified/)
    else await f.worker.close()
  }
})

test('parent authenticates host and approved artifact before creating attempts or launching any child', async () => {
  for (const mode of ['artifact', 'auth']) {
    const f = parentFixture()
    if (mode === 'artifact') f.workerConfig.assertApprovedArtifact = () => { throw new Error('synthetic artifact refusal') }
    else writePrivateCredential(f.startupFile, { operation: 'consume-effect', installationId: config.installationId, capability: 'Z'.repeat(43), postgres: privatePostgres })
    await assert.rejects(f.worker.deliver('11111111-1111-4111-8111-111111111111'), /core_effect_delivery_unverified/)
    assert.equal(f.launches(), 0); assert.equal(readdirSync(f.attemptsDirectory).length, 0)
  }
  assert.throws(() => createPrivateCoreEffectWorker(null as any), /credential_feature_incomplete/)
  assert.throws(() => createPrivateCoreEffectDrain(null as any, null as any), /credential_feature_incomplete/)
})

test('actual outbox claims and records persistence through parent/child/journal/canonical components without any native process', async () => {
  const f = fixture()
  const parent = parentFixture()
  const worker = new PrivateCoreEffectWorker(parent.workerConfig, (_executable, _args, options) => {
    const directory = options.env!.TMPDIR!
    const d = { requestFd: openSync(parent.startupFile, constants.O_RDONLY), effectFd: openSync(join(directory, 'effect.json'), constants.O_RDONLY), receiptFd: openSync(join(directory, 'receipt.json'), constants.O_WRONLY) }
    const child = new EventEmitter() as any
    child.pid = undefined; child.kill = () => { assert.fail('injected successful child must not be signalled') }
    void consumePrivateCoreEffectDescriptors({ ...d, config, open: async authorization => {
      assert.deepEqual(authorization.postgres, privatePostgres)
      return { consume: id => f.consumer.consume(id), close: async () => undefined }
    } }).then(() => child.emit('close', 0, null), () => child.emit('close', 1, null))
    return child
  })
  const outbox = new CoreChannelOutbox(f.pool, config.installationId, effectId => worker.deliver(effectId))
  const queued = await f.stage()
  const receipt = await outbox.drainOne(queued.effectId)
  assert.equal(receipt?.state, 'persisted'); assert.equal(receipt?.persisted, true); assert.equal(receipt?.delivered, false)
  assert.equal((await f.read()).count, 1)
  assert.equal(await outbox.drainOne(queued.effectId), null)
  await worker.close()
})

test('parent timeout signals only exact injected child; observed close refuses ACK without later kill', async () => {
  const f = parentFixture('timeout')
  await assert.rejects(f.worker.deliver('11111111-1111-4111-8111-111111111111'), /core_effect_delivery_unverified/)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual(f.signals, ['SIGTERM'])
  const resource = JSON.parse(readFileSync(join(f.attempt(), 'resource.json'), 'utf8'))
  assert.equal(resource.childClosed, true); assert.equal(resource.timedOut, true)
  await f.worker.close()
})

test('unknown child closure retains failure evidence and blocks new launches; shutdown cannot claim closure', async () => {
  const f = parentFixture('unknown')
  await assert.rejects(f.worker.deliver('11111111-1111-4111-8111-111111111111'), /core_effect_delivery_unverified/)
  assert.deepEqual(f.signals, ['SIGTERM', 'SIGKILL'])
  const resource = JSON.parse(readFileSync(join(f.attempt(), 'resource.json'), 'utf8'))
  assert.equal(resource.childClosed, false); assert.equal(resource.pid, null)
  await assert.rejects(f.worker.deliver('22222222-2222-4222-8222-222222222222'), /core_effect_delivery_unverified/)
  assert.equal(f.launches(), 1)
  await assert.rejects(f.worker.close(), /core_effect_delivery_unverified/)
  const retained = readFileSync(join(f.attemptsDirectory, '.effect-worker.lock'), 'utf8')
  const replacement = new PrivateCoreEffectWorker(f.workerConfig, () => { assert.fail('unknown prior worker must block a new parent instance') })
  await assert.rejects(replacement.deliver('33333333-3333-4333-8333-333333333333'), /core_effect_delivery_unverified/)
  assert.equal(readFileSync(join(f.attemptsDirectory, '.effect-worker.lock'), 'utf8'), retained)
  f.child.emit('error', new Error('synthetic late error swallowed without raw logging'))
  f.child.emit('close', null, 'SIGKILL')
  await assert.rejects(f.worker.close(), /core_effect_delivery_unverified/)
  assert.equal(resource.childClosed, false, 'original uncertain receipt remains preserved')
})

test('worker cleanup refuses a replaced lock inode and preserves both failed evidence and the replacement', async () => {
  const f = parentFixture()
  const delivery = assert.rejects(f.worker.deliver('11111111-1111-4111-8111-111111111111'), /core_effect_delivery_unverified/)
  const lockFile = join(f.attemptsDirectory, '.effect-worker.lock')
  renameSync(lockFile, join(f.attemptsDirectory, 'original-lock-evidence.json'))
  writePrivateCredential(lockFile, { operationId: 'synthetic foreign owner' })
  f.child.emit('close', 0, null)
  await delivery
  assert.deepEqual(JSON.parse(readFileSync(lockFile, 'utf8')), { operationId: 'synthetic foreign owner' })
  assert.equal(readdirSync(f.attemptsDirectory).includes('original-lock-evidence.json'), true)
  await assert.rejects(f.worker.close(), /core_effect_delivery_unverified/)
})

test('parent shutdown stops acceptance, awaits its exact child and never publishes an ACK; SQL context refuses before launch', async () => {
  const f = parentFixture()
  const delivery = assert.rejects(f.worker.deliver('11111111-1111-4111-8111-111111111111'), /core_effect_delivery_unverified/)
  await f.worker.close()
  await delivery
  assert.deepEqual(f.signals, ['SIGTERM'])
  await assert.rejects(f.worker.deliver('22222222-2222-4222-8222-222222222222'), /core_effect_delivery_unverified/)
  const other = parentFixture()
  await assert.rejects(withPostgresTransactionClient({} as any, { query: async () => ({ rows: [] }) } as any,
    () => other.worker.deliver('11111111-1111-4111-8111-111111111111')), /database_lifecycle_refused/)
  assert.equal(other.launches(), 0); assert.equal(readdirSync(other.attemptsDirectory).length, 0)
})
