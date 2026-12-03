import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CoreCredentialAuthority, credentialDigest } from '../src/core/credentials/authority.js'
import { PostgresCredentialStore } from '../src/core/credentials/postgres-store.js'
import { PostgresCoreClaimRecovery } from '../src/core/credentials/claim-recovery.js'
import { PrivateCredentialIssuer } from '../src/core/credentials/private-issuer.js'
import { canonicalHash } from '../src/core/credentials/canonical-json.js'
import { createPrivateDirectory, readPrivateCredential, writePrivateCredential } from '../src/core/credentials/private-files.js'
import type { CoreActor } from '../src/core/credentials/types.js'

// Injected SQL/state/admission semantics only: no native process, listener,
// actual PostgreSQL pool, terminal, channel service or timer is constructed.
const actor: CoreActor = { installationId: 'i', workspaceId: 'w', namespace: 'work', agentId: 'a', runtimeSessionId: 'successor-session', previousRuntimeSessionId: 'predecessor-session', family: 'codex', generation: 2, mode: 'core-credential', claimRecoveryRequired: true }
function task(id: string, status = 'in_progress') {
  return { id, list_id: 'work::workspace-w', status, updated_at: '2026-10-15T00:00:00.123456Z', last_mcp_session_id: 'original-author-transport', workspace_id: 'w' as string | null, namespace: 'work' as string | null, list_metadata: '{}', metadata_json: JSON.stringify({ assignedAgentId: 'a', routing: { assignedAgentId: 'a', claimedAt: 'original-time', claimedByStatus: status }, execution: { sourceActor: 'original-author', candidate: 'source-candidate' }, reviewedCandidate: { commit: 'reviewed-sha', reviewerAgentId: 'independent-reviewer' }, evidence: { artifact: 'original-evidence' }, lastImplementerAgentId: 'original-author' }) }
}
type Task = ReturnType<typeof task>
function fixture(initial = [task('first'), task('second', 'review_in_progress')]) {
  const state = { actor: structuredClone(actor), tasks: new Map(initial.map(row => [row.id, structuredClone(row)])), events: [] as any[], audit: [] as any[] }
  const sql: string[] = []
  let now = Date.now()
  let paused = false
  let failEvent = false
  let loseCommit = false
  let refuseTable = false
  let derivedClaim = false
  let expireDuringBatch = false
  let tableLocked = false
  let releaseTable: (() => void) | undefined
  let tableReleased: Promise<void> = Promise.resolve()
  let beforeLock: () => Promise<void> = async () => undefined
  let beforeRead: () => Promise<void> = async () => undefined
  const pool = { connect: async () => {
    let pendingActor: CoreActor | undefined
    const pendingTasks = new Map<string, Task>()
    let events: any[] = []
    let audit: any[] = []
    let statementSnapshots = false
    let inheritedSnapshot = new Map<string, Task>()
    const finish = () => { tableLocked = false; releaseTable?.(); releaseTable = undefined }
    return { query: async (statement: string, args: any[] = []) => {
      sql.push(statement)
      // Inject a server/user default of REPEATABLE READ. An unqualified BEGIN
      // freezes the membership snapshot before the later private table barrier.
      // Explicit READ COMMITTED must see a scheduler commit before that barrier.
      if (statement === 'BEGIN' || statement === 'BEGIN ISOLATION LEVEL READ COMMITTED') {
        statementSnapshots = statement !== 'BEGIN'
        inheritedSnapshot = structuredClone(state.tasks)
        return { rows: [], rowCount: 0 }
      }
      if (statement.startsWith('SELECT format')) return { rows: [{ format: 1, minimum_reader: 1, restore_generation: 1 }], rowCount: 1 }
      if (statement.includes("set_config('statement_timeout'")) return { rows: [{ configured_ms: '1000' }], rowCount: 1 }
      const policyRows = (row: Record<string, unknown>) => statement.includes('core_policy_rows AS MATERIALIZED')
        ? { rows: [{ row_count: '1', byte_count: String(Buffer.byteLength(JSON.stringify(row)) * 6), payload: [{ ...row, metadata_valid: true }] }], rowCount: 1 }
        : { rows: [row], rowCount: 1 }
      if (statement === "SET LOCAL statement_timeout = '5s'") return { rows: [], rowCount: 0 }
      if (statement.startsWith('SELECT record FROM core_auth_actors') || (statement.includes('core_registry_rows AS MATERIALIZED') && statement.includes('FROM core_auth_actors'))) {
        const payload = [{ record: structuredClone(pendingActor ?? state.actor) }]
        return statement.includes('core_registry_rows AS MATERIALIZED') ? { rows: [{ row_count: '1', byte_count: String(Buffer.byteLength(JSON.stringify(payload)) * 6), payload }], rowCount: 1 } : { rows: payload, rowCount: 1 }
      }
      if (statement.includes('pg_advisory_xact_lock_shared')) return { rows: [], rowCount: 1 }
      if (statement.includes('FROM workspaces WHERE')) return policyRows({ id: 'w', namespace: 'work', status: 'active', metadata_json: '{}' })
      if (statement.includes('FROM schema_meta')) return policyRows({ value: paused ? '{"codex":{"enabled":false}}' : '{}' })
      if (statement.includes('FROM agent_instances')) return policyRows({ id: 'a', workspace_id: 'w', family: 'codex', role_json: '["dev","reviewer","qa"]', session_id: state.actor.runtimeSessionId, status: 'active', unexpired: true, metadata_json: '{}' })
      if (statement.includes('FROM sessions')) return policyRows({ id: state.actor.runtimeSessionId, workspace_id: 'w', agent_id: 'a', status: 'active' })
      if (statement.startsWith('LOCK TABLE')) {
        assert.equal(statement, 'LOCK TABLE tasks IN SHARE ROW EXCLUSIVE MODE NOWAIT')
        await beforeLock()
        if (refuseTable) throw new Error('synthetic private membership lock contention')
        assert.equal(tableLocked, false)
        tableLocked = true
        tableReleased = new Promise(resolve => { releaseTable = resolve })
        return { rows: [], rowCount: 0 }
      }
      if (statement.includes('FROM tasks t LEFT JOIN')) {
        assert.match(statement, /LEFT JOIN workspaces/)
        assert.match(statement, /FOR UPDATE OF t/)
        assert.match(statement, /status NOT IN \('tested', 'done', 'cancelled'\)/)
        await beforeRead()
        const visible = statementSnapshots ? state.tasks : inheritedSnapshot
        const rows = [...new Map([...visible, ...pendingTasks]).values()].filter(row => {
          const metadata = JSON.parse(row.metadata_json)
          return !['tested', 'done', 'cancelled'].includes(row.status) && (metadata.assignedAgentId === args[0] || metadata.routing?.assignedAgentId === args[0])
        }).sort((a, b) => a.id.localeCompare(b.id)).slice(0, args[1])
        // The native pg parser returns Date for an uncast timestamptz column.
        // Require the source's exact UTC/microsecond text projection for CAS.
        const projected = statement.includes('to_char(t.updated_at')
          ? rows
          : rows.map(row => ({ ...row, updated_at: new Date(row.updated_at) }))
        return { rows: structuredClone(projected), rowCount: rows.length }
      }
      if (statement.startsWith('UPDATE tasks SET metadata_json')) {
        assert.equal(tableLocked, true)
        assert.equal(statement.includes('last_mcp_session_id'), false)
        const row = state.tasks.get(args[0])!
        assert.deepEqual([row.list_id, row.status, row.updated_at, row.metadata_json], [args[3], args[4], args[5], args[6]])
        assert.match(args[2], /\.\d{6}Z$/)
        pendingTasks.set(row.id, { ...row, metadata_json: args[1], updated_at: args[2] })
        if (derivedClaim) pendingTasks.set('derived-hidden-claim', task('derived-hidden-claim'))
        return { rows: [{ id: row.id }], rowCount: 1 }
      }
      if (statement.startsWith('INSERT INTO task_events')) {
        if (failEvent) throw new Error('synthetic secret database event diagnostic')
        events.push({ taskId: args[1], payload: JSON.parse(args[2]) })
        if (expireDuringBatch) now += 300_001
        return { rows: [], rowCount: 1 }
      }
      if (statement.startsWith('INSERT INTO core_auth_actors')) { pendingActor = JSON.parse(args[2]); return { rows: [], rowCount: 1 } }
      if (statement.startsWith('INSERT INTO core_auth_audit')) { audit.push(JSON.parse(args[1])); return { rows: [], rowCount: 1 } }
      if (statement === 'COMMIT') {
        if (pendingActor) state.actor = pendingActor
        for (const [id, row] of pendingTasks) state.tasks.set(id, row)
        state.events.push(...events)
        state.audit.push(...audit)
        pendingTasks.clear(); events = []; audit = []
        finish()
        if (loseCommit) throw new Error('synthetic secret COMMIT diagnostic')
        return { rows: [], rowCount: 0 }
      }
      if (statement === 'ROLLBACK') { pendingTasks.clear(); events = []; audit = []; pendingActor = undefined; finish(); return { rows: [], rowCount: 0 } }
      throw new Error(`unexpected injected claim query: ${statement}`)
    }, release: () => { finish() } }
  } }
  const authority = new CoreCredentialAuthority(new PostgresCredentialStore(pool as any, 'i', 1, () => 1), 'i')
  const recovery = new PostgresCoreClaimRecovery(authority, () => now)
  const directory = mkdtempSync(join(tmpdir(), 'core-private-claims-'))
  createPrivateDirectory(directory)
  const capability = 'R'.repeat(43)
  const config = { installationId: 'i', issuerId: 'private-operator', credentialDirectory: directory, capabilityHash: credentialDigest(capability), serverUrl: 'http://127.0.0.1:8787/core/mcp' }
  const issuer = new PrivateCredentialIssuer(authority, config, async () => { throw new Error('recovery cannot materialize identities') })
  return { state, sql, authority, recovery, issuer, capability, tableLocked: () => tableLocked, beforeLock: (fn: () => Promise<void>) => { beforeLock = fn }, beforeRead: (fn: () => Promise<void>) => { beforeRead = fn }, pause: () => { paused = true }, failEvent: () => { failEvent = true }, loseCommit: (value = true) => { loseCommit = value }, refuseTable: () => { refuseTable = true }, derivedClaim: () => { derivedClaim = true }, expireDuringBatch: () => { expireDuringBatch = true }, advance: () => { now += 300_001 }, insertAsScheduler: async (row: Task) => { if (tableLocked) await tableReleased; state.tasks.set(row.id, row) } }
}

test('private S1 executor covers the full current claim set while preserving phase, candidates, attribution and original claim times', async () => {
  const f = fixture([task('first'), task('second', 'changes_required'), task('terminal', 'tested')])
  const before = structuredClone(f.state)
  const manifest = await f.recovery.inspect('a')
  assert.equal(manifest.claims.length, 2)
  assert.equal(f.state.actor.claimRecoveryRequired, true)
  assert.equal(f.sql.some(sql => sql.startsWith('LOCK TABLE')), false, 'inspection alone never clears membership')
  assert.equal(await f.recovery.recover(manifest, canonicalHash(manifest)), 2)
  assert.equal(f.state.actor.claimRecoveryRequired, false)
  for (const id of ['first', 'second']) {
    const row = f.state.tasks.get(id)!
    const metadata = JSON.parse(row.metadata_json)
    const recovery = metadata.coreClaimRecovery
    delete metadata.coreClaimRecovery
    assert.deepEqual(metadata, JSON.parse(before.tasks.get(id)!.metadata_json))
    assert.equal(row.status, before.tasks.get(id)!.status)
    assert.equal(row.last_mcp_session_id, 'original-author-transport')
    assert.equal(recovery.fromSessionId, 'predecessor-session')
    assert.equal(recovery.toSessionId, 'successor-session')
    assert.notEqual(row.updated_at, before.tasks.get(id)!.updated_at)
  }
  assert.deepEqual(f.state.tasks.get('terminal'), before.tasks.get('terminal'))
  assert.equal(f.state.events.length, 2)
  assert.equal(f.state.audit.at(-1).action, 'claims_explicitly_recovered')
  await assert.rejects(f.recovery.recover(manifest, canonicalHash(manifest)), /policy_denied/)
})

test('partial, duplicate, stale metadata and session-generation approvals cannot clear the global S1 fence', async () => {
  for (const mutation of ['partial', 'duplicate', 'metadata', 'generation']) {
    const f = fixture()
    const manifest = await f.recovery.inspect('a')
    if (mutation === 'partial') manifest.claims.pop()
    if (mutation === 'duplicate') manifest.claims[1] = { ...manifest.claims[0] }
    if (mutation === 'metadata') f.state.tasks.get('first')!.metadata_json = JSON.stringify({ ...JSON.parse(f.state.tasks.get('first')!.metadata_json), reviewedCandidate: { commit: 'new-candidate' } })
    if (mutation === 'generation') f.state.actor.generation++
    await assert.rejects(f.recovery.recover(manifest, canonicalHash(manifest)), /policy_denied/)
    assert.equal(f.state.actor.claimRecoveryRequired, true)
    assert.deepEqual(f.state.events, [])
  }
})

test('a scheduler phantom before the membership barrier refuses recovery; a writer after it waits until commit', { timeout: 2000 }, async () => {
  const before = fixture()
  const stale = await before.recovery.inspect('a')
  before.beforeLock(async () => { before.state.tasks.set('new-before-lock', task('new-before-lock')) })
  await assert.rejects(before.recovery.recover(stale, canonicalHash(stale)), /policy_denied/)
  assert.equal(before.state.actor.claimRecoveryRequired, true)
  const during = fixture()
  const manifest = await during.recovery.inspect('a')
  let inserted = false
  let pending: Promise<void> | undefined
  during.beforeRead(async () => {
    assert.equal(during.tableLocked(), true)
    if (pending) return
    pending = during.insertAsScheduler(task('new-after-recovery')).then(() => { inserted = true })
    await Promise.resolve()
    assert.equal(inserted, false, 'the membership barrier blocks independent scheduler writes')
  })
  assert.equal(await during.recovery.recover(manifest, canonicalHash(manifest)), 2)
  await pending
  assert.equal(inserted, true)
  assert.equal(during.state.actor.claimRecoveryRequired, false)
  assert.equal(during.state.events.length, 2)
})

test('foreign/orphaned/mixed-owner claims, paused family and expired approval fail closed without clearing recovery', async () => {
  for (const failure of ['foreign', 'orphan', 'owner', 'paused', 'expired']) {
    const f = fixture()
    const manifest = await f.recovery.inspect('a')
    const row = f.state.tasks.get('first')!
    if (failure === 'foreign') row.workspace_id = 'foreign'
    if (failure === 'orphan') row.workspace_id = null
    if (failure === 'owner') row.metadata_json = JSON.stringify({ assignedAgentId: 'foreign', routing: { assignedAgentId: 'a' } })
    if (failure === 'paused') f.pause()
    if (failure === 'expired') f.advance()
    await assert.rejects(f.recovery.recover(manifest, canonicalHash(manifest)), /policy_denied/)
    assert.equal(f.state.actor.claimRecoveryRequired, true)
    assert.deepEqual(f.state.events, [])
  }
})

test('private issuer inspection/recovery uses private manifests, authenticates before SQL, and never accepts a model-provided claim array', async () => {
  const f = fixture()
  await assert.rejects(f.issuer.execute({ operation: 'inspect-claims', capability: 'S'.repeat(43), agentId: 'a' }), /enrollment_denied/)
  await assert.rejects(f.issuer.execute({ operation: 'recover-claims', capability: f.capability, agentId: 'a', claims: [] }), /enrollment_denied/)
  assert.equal(f.sql.length, 0)
  const receipt = await f.issuer.execute({ operation: 'inspect-claims', capability: f.capability, agentId: 'a' })
  const manifest = readPrivateCredential(receipt.privateFile!) as any
  assert.equal(receipt.manifestHash, canonicalHash(manifest))
  assert.equal(JSON.stringify(receipt).includes(f.capability), false)
  assert.equal(JSON.stringify(receipt).includes('first'), false)
  const recovered = await f.issuer.execute({ operation: 'recover-claims', capability: f.capability, agentId: 'a', recoveryId: receipt.recoveryId, manifestHash: receipt.manifestHash })
  assert.equal(recovered.claimCount, 2)
  assert.equal(f.state.actor.claimRecoveryRequired, false)
  assert.deepEqual(readPrivateCredential(receipt.privateFile!), manifest, 'private source manifest is retained unchanged')
})

test('event rollback and lost COMMIT ACK remain unverified to the private caller without raw errors or blind recovery', async () => {
  for (const failure of ['event', 'commit']) {
    const f = fixture()
    const receipt = await f.issuer.execute({ operation: 'inspect-claims', capability: f.capability, agentId: 'a' })
    if (failure === 'event') f.failEvent()
    else f.loseCommit()
    await assert.rejects(f.issuer.execute({ operation: 'recover-claims', capability: f.capability, agentId: 'a', recoveryId: receipt.recoveryId, manifestHash: receipt.manifestHash }), error => {
      assert.equal((error as Error).message, 'private_claim_recovery_unverified: inspect private authority state before retrying')
      return true
    })
    assert.equal(f.state.actor.claimRecoveryRequired, failure === 'event')
    assert.equal(f.state.events.length, failure === 'event' ? 0 : 2)
    f.loseCommit(false)
    const status = await f.issuer.execute({ operation: 'claim-recovery-status', capability: f.capability, agentId: 'a', recoveryId: receipt.recoveryId, manifestHash: receipt.manifestHash })
    assert.equal(status.matchedReceipt, failure === 'commit')
    assert.equal(status.claimRecoveryRequired, failure === 'event')
  }
})

test('tampered private manifests and explicit empty-set approvals cannot silently expand recovery', async () => {
  const tampered = fixture()
  const receipt = await tampered.issuer.execute({ operation: 'inspect-claims', capability: tampered.capability, agentId: 'a' })
  const manifest = readPrivateCredential(receipt.privateFile!) as any
  manifest.claims.pop()
  writePrivateCredential(receipt.privateFile!, manifest)
  await assert.rejects(tampered.issuer.execute({ operation: 'recover-claims', capability: tampered.capability, agentId: 'a', recoveryId: receipt.recoveryId, manifestHash: receipt.manifestHash }), /private_claim_recovery_unverified/)
  assert.equal(tampered.state.actor.claimRecoveryRequired, true)
  const empty = fixture([])
  const approval = await empty.recovery.inspect('a')
  assert.equal(await empty.recovery.recover(approval, canonicalHash(approval)), 0)
  assert.equal(empty.state.actor.claimRecoveryRequired, false)
  assert.equal(empty.state.events.length, 0)
})

test('private membership contention and a derived new claim after row writes refuse the whole recovery', async () => {
  for (const failure of ['contention', 'derived', 'expiry']) {
    const f = fixture()
    const manifest = await f.recovery.inspect('a')
    const before = structuredClone(f.state)
    if (failure === 'contention') f.refuseTable()
    else if (failure === 'derived') f.derivedClaim()
    else f.expireDuringBatch()
    await assert.rejects(f.recovery.recover(manifest, canonicalHash(manifest)))
    assert.deepEqual(f.state, before)
  }
})

test('a private approval larger than the descriptor budget is read through the bounded manifest file, never silently truncated', async () => {
  const f = fixture(Array.from({ length: 100 }, (_, index) => task(`task-${String(index).padStart(3, '0')}`)))
  const receipt = await f.issuer.execute({ operation: 'inspect-claims', capability: f.capability, agentId: 'a' })
  assert.equal(receipt.claimCount, 100)
  assert.throws(() => readPrivateCredential(receipt.privateFile!), /unsafe_file/)
  const recovered = await f.issuer.execute({ operation: 'recover-claims', capability: f.capability, agentId: 'a', recoveryId: receipt.recoveryId, manifestHash: receipt.manifestHash })
  assert.equal(recovered.claimCount, 100)
  assert.equal(f.state.events.length, 100)
  const excessive = fixture(Array.from({ length: 513 }, (_, index) => task(`excess-${index}`)))
  await assert.rejects(excessive.recovery.inspect('a'), /policy_denied/)
  assert.equal(excessive.state.actor.claimRecoveryRequired, true)
  assert.equal(excessive.state.events.length, 0)
})

test('a callback without complete private recovery evidence cannot clear the S1 actor fence', async () => {
  const f = fixture()
  const before = structuredClone(f.state)
  await assert.rejects(f.authority.recoverClaims('a', async () => undefined as any), /policy_denied/)
  assert.deepEqual(f.state, before)
})
