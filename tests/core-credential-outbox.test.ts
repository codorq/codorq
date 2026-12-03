import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readdirSync, linkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CoreChannelOutbox, stageCoreChannelIntent, type CoreChannelIntent } from '../src/core/credentials/outbox.js'
import { CoreEffectJournal } from '../src/channel/core-effect-journal.js'
import { PostgresCredentialStore, PostgresCredentialTransaction } from '../src/core/credentials/postgres-store.js'
import { CoreCredentialAuthority, credentialDigest } from '../src/core/credentials/authority.js'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'
import { canonicalHash } from '../src/core/credentials/canonical-json.js'
import { CREDENTIAL_TTL_MS, type CorePrincipal, type CoreCredential, type CredentialStore, type CredentialTransaction } from '../src/core/credentials/types.js'

const principal: CorePrincipal = { credentialId: 'synthetic-public-credential', credentialExpiresAt: Date.now() + 60000, roleCeiling: ['dev'], actor: { installationId: 'installation-a', workspaceId: 'workspace-a', namespace: 'work', agentId: 'actor-a', runtimeSessionId: 'session-a', family: 'codex', generation: 1, mode: 'core-credential' }, scopes: ['channel:write'], roles: ['dev'], transportId: 'transport-a', bindingGeneration: 1 }
type Row = { id: string; payload: CoreChannelIntent; content_hash: string; state: string; attempts: number; attempt_id?: string }

function fixture() {
  const committed = new Map<string, Row>()
  let transactionActive = false
  const pool = {
    query: async (sql: string, args: any[] = []) => {
      const row = committed.get(args[1])
      if (sql.startsWith('SELECT payload')) return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
      if (sql.startsWith('UPDATE core_auth_outbox SET state = $3')) {
        if (!row || row.attempt_id !== args[6]) return { rows: [], rowCount: 0 }
        row.state = args[2]
        return { rows: [{ id: row.id }], rowCount: 1 }
      }
      throw new Error('unexpected injected outbox query')
    },
    connect: async () => {
      let staged = new Map<string, Row>()
      return {
        query: async (sql: string, args: any[] = []) => {
          if (sql === 'BEGIN' || sql === 'BEGIN ISOLATION LEVEL READ COMMITTED') { transactionActive = true; return { rows: [], rowCount: 0 } }
          if (sql === 'COMMIT') { for (const [id, row] of staged) committed.set(id, row); transactionActive = false; return { rows: [], rowCount: 0 } }
          if (sql === 'ROLLBACK') { staged.clear(); transactionActive = false; return { rows: [], rowCount: 0 } }
          if (sql.includes("set_config('statement_timeout'")) return { rows: [{ configured_ms: '1000' }], rowCount: 1 }
          if (sql.startsWith('SELECT format')) return { rows: [{ format: 1, minimum_reader: 1, restore_generation: 1 }], rowCount: 1 }
          if (sql.startsWith('INSERT INTO core_auth_outbox (')) {
            staged.set(args[0], { id: args[0], payload: JSON.parse(args[7]), content_hash: args[8], state: 'queued', attempts: 0 })
            return { rows: [], rowCount: 1 }
          }
          if (sql.startsWith('INSERT INTO core_auth_audit')) return { rows: [], rowCount: 1 }
          if (sql.startsWith('INSERT INTO core_auth_outbox_attempts') || sql.startsWith('UPDATE core_auth_outbox_attempts')) return { rows: [], rowCount: 1 }
          if (sql.startsWith('UPDATE core_auth_outbox SET state = $3')) {
            const row = committed.get(args[1])
            if (!row || row.attempt_id !== args[6]) return { rows: [], rowCount: 0 }
            staged.set(row.id, { ...structuredClone(row), state: args[2] })
            return { rows: [{ id: row.id }], rowCount: 1 }
          }
          if (sql.startsWith('SELECT id, payload')) {
            const row = [...committed.values()].find(value => (!args[1] || value.id === args[1]) && ['queued', 'failed'].includes(value.state))
            if (row) staged.set(row.id, structuredClone(row))
            return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 }
          }
          if (sql.startsWith("UPDATE core_auth_outbox SET state = 'in_flight'")) {
            const row = staged.get(args[0])!
            row.state = 'in_flight'
            row.attempt_id = args[1]
            row.attempts++
            return { rows: [], rowCount: 1 }
          }
          throw new Error('unexpected injected transaction query')
        }, release: () => undefined
      }
    }
  }
  const store = new PostgresCredentialStore(pool as any, principal.actor.installationId)
  return { pool: pool as any, store, committed, transactionActive: () => transactionActive }
}

test('rollback discards staged intent and no journal/IPC effect occurs before successful commit', async () => {
  const f = fixture()
  let delivered = 0
  const outbox = new CoreChannelOutbox(f.pool, principal.actor.installationId, async () => { delivered++; throw new Error('must not run') })
  await assert.rejects(f.store.transaction(async tx => {
    const receipt = await stageCoreChannelIntent(tx, principal, { topic: 'workspace/workspace-a/lead', message: 'synthetic rollback fixture' })
    assert.equal(receipt.queued, true)
    assert.equal(receipt.persisted, false)
    assert.equal(f.committed.size, 0)
    await assert.rejects(outbox.drainOne(receipt.effectId), /database_lifecycle_refused/)
    throw new Error('synthetic rollback')
  }, 'request'), /synthetic rollback/)
  assert.equal(f.committed.size, 0)
  assert.equal(await outbox.drainOne(), null)
  assert.equal(delivered, 0)
})

test('lost ACK after durable persistence retries with one logical journal record and honest receipts', async () => {
  const f = fixture()
  const directory = mkdtempSync(join(tmpdir(), 'core-journal-owned-'))
  chmodSync(directory, 0o700)
  let attempts = 0
  let outbox: CoreChannelOutbox
  const journal = new CoreEffectJournal(directory, effectId => outbox.loadCommittedIntent(effectId))
  outbox = new CoreChannelOutbox(f.pool, principal.actor.installationId, async effectId => {
    assert.equal(f.transactionActive(), false, 'SQL is released BEFORE IPC/journal work')
    const ack = await journal.persist(effectId)
    if (++attempts === 1) throw new Error('synthetic lost ack')
    return ack
  })
  const staged = await f.store.transaction(tx => stageCoreChannelIntent(tx, principal, { topic: 'workspace/workspace-a/lead', message: 'synthetic persistent message' }), 'request')
  assert.equal(staged.persisted, false)
  const lost = await outbox.drainOne(staged.effectId)
  assert.equal(lost?.state, 'failed')
  assert.equal(lost?.persisted, false)
  assert.equal(readdirSync(directory).filter(name => name.endsWith('.json')).length, 1)
  const journalFile = join(directory, readdirSync(directory).find(name => name.endsWith('.json'))!)
  // Simulate a process stopping after the durable link but before unlinking its
  // exact temporary inode. Replay must still acknowledge the one logical record.
  linkSync(journalFile, join(directory, '.effect-synthetic-crash-leftover'))
  const replay = await outbox.drainOne(staged.effectId)
  assert.equal(replay?.state, 'persisted')
  assert.equal(replay?.persisted, true)
  assert.equal(replay?.delivered, false)
  assert.equal(attempts, 2)
  assert.equal(readdirSync(directory).filter(name => name.endsWith('.json')).length, 1)
  assert.equal(await outbox.drainOne(staged.effectId), null)
  // The synthetic immutable journal is retained under the exact owned TMPDIR as
  // crash/replay evidence; it contains no runtime credential or private payload.
})

test('real authority and stage callbacks enforce revoke-before-commit; committed intent can persist after revoke without disclosure', async () => {
  const secret = 'E'.repeat(43)
  const seed: CoreCredential = { id: principal.credentialId, installationGeneration: 1, state: 'active', tokenHash: credentialDigest(secret), actor: { ...principal.actor }, scopes: ['channel:write'], roleCeiling: ['dev'], issuedAt: 1000, expiresAt: 1000 + CREDENTIAL_TTL_MS, revokedAt: null, enrollmentId: 'synthetic-enrollment', predecessorId: null, issuerPermissions: { createActor: false, takeover: false }, transportId: principal.transportId, bindingGeneration: 1 }
  let current = structuredClone(seed)
  const committed = new Map<string, { intent: CoreChannelIntent; contentHash: string }>()
  let tail: Promise<unknown> = Promise.resolve()
  const pool = {} as any
  const store: CredentialStore = { transaction: operation => {
    const run = tail.then(async () => {
      const candidate = structuredClone(current)
      const staged = new Map<string, { intent: CoreChannelIntent; contentHash: string }>()
      const client = { query: async (sql: string, args: any[]) => {
        assert.match(sql, /^INSERT INTO core_auth_outbox/)
        staged.set(args[0], { intent: JSON.parse(args[7]), contentHash: args[8] })
        return { rows: [], rowCount: 1 }
      } }
      const result = await withPostgresTransactionClient(pool, client as any, async () => {
        class InjectedTransaction extends PostgresCredentialTransaction {
          override async getCredential(hash: string) { return hash === candidate.tokenHash ? candidate : null }
          override async getCredentialById(id: string) { return id === candidate.id ? candidate : null }
          override async getActor() { return candidate.actor }
          override async putCredential(value: CoreCredential) { Object.assign(candidate, structuredClone(value)) }
          override async audit() { /* Contract audit payloads contain no secret; not a real PG run. */ }
        }
        return operation(new InjectedTransaction(principal.actor.installationId))
      })
      current = candidate
      for (const [id, record] of staged) committed.set(id, record)
      return result
    })
    tail = run.catch(() => undefined)
    return run
  } }
  const authority = new CoreCredentialAuthority(store, principal.actor.installationId, () => 2000)
  const request = { secret, transportId: principal.transportId, bindingGeneration: 1, scope: 'channel:write' as const }
  const policy = async () => ({ ...principal.actor, roles: ['dev'], active: true, workspaceAvailable: true, familyEnabled: true })
  let stagedId = ''
  let stagedReady!: () => void
  let commit!: () => void
  const ready = new Promise<void>(resolve => { stagedReady = resolve })
  const barrier = new Promise<void>(resolve => { commit = resolve })
  const writing = authority.withRequest(request, policy, async (tx, caller) => {
    stagedId = (await stageCoreChannelIntent(tx, caller, { topic: 'workspace/workspace-a/lead', message: 'synthetic prior authorized work' })).effectId
    stagedReady()
    await barrier
  })
  await ready
  assert.equal(committed.size, 0)
  const revoking = authority.revoke({ credentialId: seed.id })
  commit()
  await Promise.all([writing, revoking])
  assert.equal(committed.size, 1)
  const directory = mkdtempSync(join(tmpdir(), 'core-prior-intent-owned-'))
  chmodSync(directory, 0o700)
  const journal = new CoreEffectJournal(directory, async id => committed.get(id) ?? null)
  assert.equal((await journal.persist(stagedId)).persisted, true)
  let output = false
  await assert.rejects(authority.withRequest(request, policy, async () => { output = true }), /authentication_required/)
  assert.equal(output, false)
  await assert.rejects(authority.withRequest(request, policy, (tx, caller) => stageCoreChannelIntent(tx, caller, { topic: 'workspace/workspace-a/lead', message: 'must never enqueue' })), /authentication_required/)
  assert.equal(committed.size, 1)
})

test('IPC failure, forged hash ACK and stale attempt never claim persistence or live delivery', async () => {
  const f = fixture()
  let attempts = 0
  const outbox = new CoreChannelOutbox(f.pool, principal.actor.installationId, async effectId => {
    assert.equal(f.transactionActive(), false)
    if (++attempts === 1) throw new Error('synthetic IPC unavailable')
    if (attempts === 2) return { effectId, contentHash: 'wrong-hash', persisted: true, delivered: true }
    const row = f.committed.get(effectId)!
    row.attempt_id = 'newer-owner'
    return { effectId, contentHash: row.content_hash, persisted: true, delivered: true }
  })
  const staged = await f.store.transaction(tx => stageCoreChannelIntent(tx, principal, { topic: 'workspace/workspace-a/lead', message: 'synthetic failed delivery' }), 'request')
  for (let count = 0; count < 3; count++) {
    const result = await outbox.drainOne(staged.effectId)
    assert.equal(result?.persisted, false)
    assert.equal(result?.delivered, false)
    if (count === 2) assert.equal(result?.error, 'attempt_replaced')
  }
})

test('canonical content hash survives PostgreSQL JSONB key reordering and rejects tampered journal intents', async () => {
  assert.equal(canonicalHash({ a: 1, b: { c: 2, d: 3 } }), canonicalHash({ b: { d: 3, c: 2 }, a: 1 }))
  const f = fixture()
  let calls = 0
  const outbox = new CoreChannelOutbox(f.pool, principal.actor.installationId, async () => { calls++; throw new Error('must not forward') })
  const staged = await f.store.transaction(tx => stageCoreChannelIntent(tx, principal, { topic: 'workspace/workspace-a/lead', message: 'synthetic integrity fixture' }), 'request')
  f.committed.get(staged.effectId)!.payload.message = 'tampered'
  const result = await outbox.drainOne(staged.effectId)
  assert.equal(result?.error, 'payload_integrity_failed')
  assert.equal(result?.persisted, false)
  assert.equal(calls, 0)
})
