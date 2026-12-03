import test from 'node:test'
import assert from 'node:assert/strict'
import { OwnedCoreCheckpointStore, assertCoreCheckpointInput, CORE_CHECKPOINT_MAX_BYTES } from '../src/core/credentials/owned-checkpoint.js'
import { OwnedCoreTools } from '../src/core/credentials/owned-tools.js'
import { PostgresCredentialStore } from '../src/core/credentials/postgres-store.js'
import { withCoreExecution } from '../src/core/credentials/execution-context.js'
import type { CorePrincipal, CoreScope } from '../src/core/credentials/types.js'

// SOURCE / UNRUN. Fake pg protocol only: no real Pool, PostgreSQL, network or process.
function principalWith(scopes: CoreScope[] = ['work:read', 'continuation:write'], session = 'session-a'): CorePrincipal {
  return { credentialId: 'synthetic-credential', credentialExpiresAt: Date.now() + 60_000, roles: ['dev'], roleCeiling: ['dev'], scopes, transportId: 'transport', bindingGeneration: 1,
    actor: { installationId: 'installation-a', workspaceId: 'workspace-a', namespace: 'work', agentId: 'actor-a', runtimeSessionId: session, family: 'codex', generation: 1, mode: 'core-credential' } }
}

function fixture(taskScope: 'own' | 'foreign' | 'missing' = 'own') {
  let rows = new Map<string, Record<string, any>>()
  let audits: Record<string, unknown>[] = []
  const sql: string[] = []
  const state = { failCommit: false, extraRows: [] as Record<string, any>[] }
  const pool = { connect: async () => {
    let pending = structuredClone(rows)
    let pendingAudits = structuredClone(audits)
    return { query: async (text: string, args: any[] = []) => {
      sql.push(text)
      if (/agent_checkpoint\b|last_activity_digest|context_lifecycle/.test(text)) throw new Error('legacy checkpoint store touched')
      if (text === 'BEGIN' || text === 'BEGIN ISOLATION LEVEL READ COMMITTED' || text === 'ROLLBACK') return { rows: [], rowCount: 0 }
      if (text === 'COMMIT') {
        if (state.failCommit) throw new Error('synthetic commit failure')
        rows = pending; audits = pendingAudits
        return { rows: [], rowCount: 0 }
      }
      if (text.includes("set_config('statement_timeout'")) return { rows: [{ configured_ms: '1000' }], rowCount: 1 }
      if (text.startsWith('SELECT format')) return { rows: [{ format: 1, minimum_reader: 1, restore_generation: 1 }], rowCount: 1 }
      if (text.includes('metadata_scope_valid')) {
        assert.match(text, /FROM tasks t JOIN task_lists l/)
        if (taskScope === 'missing') return { rows: [], rowCount: 0 }
        return { rows: [{ workspace_id: taskScope === 'own' ? 'workspace-a' : 'workspace-b', namespace: 'work', metadata_scope_valid: true }], rowCount: 1 }
      }
      if (text.startsWith('INSERT INTO core_auth_checkpoints')) {
        const at = new Date()
        pending.set(args[3], { installationId: args[0], workspaceId: args[1], namespace: args[2], agentId: args[3], recordId: args[4], originSessionId: args[5],
          checkpointTrigger: args[8], payload: JSON.parse(args[9]), contentHash: args[10], ownershipHash: args[11], updatedAt: at.toISOString() })
        return { rows: [{ record_id: args[4], updated_at: at }], rowCount: 1 }
      }
      if (text.startsWith('INSERT INTO core_auth_audit')) { pendingAudits.push(JSON.parse(args[1])); return { rows: [], rowCount: 1 } }
      if (text.includes('FROM core_auth_checkpoints')) {
        assert.match(text, /WHERE installation_id = \$1 AND workspace_id = \$2 AND namespace = \$3 AND agent_id = \$4/)
        const found = [...pending.values(), ...state.extraRows].filter(row => row.installationId === args[0] && row.workspaceId === args[1] && row.namespace === args[2] && row.agentId === args[3])
        return { rows: [{ row_count: String(found.length), byte_count: String(Buffer.byteLength(JSON.stringify(found))), payload: found }], rowCount: 1 }
      }
      throw new Error('unexpected owned-checkpoint query')
    }, release: () => undefined }
  } }
  const store = new PostgresCredentialStore(pool as any, 'installation-a')
  const checkpoints = new OwnedCoreCheckpointStore()
  const run = <T>(principal: CorePrincipal, op: (tx: any) => Promise<T>) => store.transaction(tx => withCoreExecution(principal, () => op(tx)).then(value => value.result), 'request')
  return { store, checkpoints, run, state, sql, rows: () => rows, audits: () => audits }
}
const capture = (f: ReturnType<typeof fixture>, principal: CorePrincipal, args: Record<string, unknown>) => f.run(principal, tx => f.checkpoints.capture(tx, principal, args))
const read = (f: ReturnType<typeof fixture>, principal: CorePrincipal) => f.run(principal, tx => f.checkpoints.read(tx, principal))

test('K01 owned capture writes one principal-keyed row and one audit event, and never reports a lifecycle', async () => {
  const f = fixture()
  const p = principalWith()
  const tools = new OwnedCoreTools()
  assert.equal(tools.handles('capture_checkpoint'), true)
  const result = await f.run(p, tx => tools.execute(tx, p, 'capture_checkpoint', { workspaceId: 'workspace-a', namespace: 'work', trigger: 'pre_compact', activeTaskId: 'task-1', status: 'reviewing', nextSteps: ['finish'] })) as Record<string, unknown>
  assert.equal(result.perAgentCheckpoint, 'written'); assert.equal(result.agentId, 'actor-a'); assert.equal(result.sessionId, 'session-a')
  assert.equal(Object.hasOwn(result, 'contextLifecycle'), false); assert.equal(Object.hasOwn(result, 'checkpoint'), false)
  assert.equal(f.rows().size, 1)
  const row = f.rows().get('actor-a')!
  assert.deepEqual([row.installationId, row.workspaceId, row.namespace, row.agentId, row.originSessionId], ['installation-a', 'workspace-a', 'work', 'actor-a', 'session-a'])
  assert.equal(row.recordId, result.checkpointId)
  assert.deepEqual(f.audits().map(event => event.action), [`checkpoint_captured:${result.checkpointId}:${result.contentHash}`])
  assert.equal(f.sql.filter(text => text.startsWith('INSERT INTO core_auth_checkpoints')).length, 1)
  const full = await f.run(p, tx => tools.execute(tx, p, 'capture_checkpoint', { trigger: 'operator', status: 'again', detail: 'full' })) as Record<string, unknown>
  assert.deepEqual(full.checkpoint, { status: 'again', touchedFiles: [], nextSteps: [], openQuestions: [] })
})

test('K02 selector mismatches and a foreign or missing active task refuse before any checkpoint write', async () => {
  const p = principalWith()
  for (const args of [{ workspaceId: 'workspace-b' }, { namespace: 'global' }, { actorAgentId: 'peer' }, { agentId: 'peer' }]) {
    const f = fixture()
    await assert.rejects(capture(f, p, { trigger: 'operator', status: 'x', ...args }), /scope_denied/)
    assert.equal(f.sql.some(text => text.startsWith('INSERT')), false)
  }
  for (const taskScope of ['foreign', 'missing'] as const) {
    const f = fixture(taskScope)
    await assert.rejects(capture(f, p, { trigger: 'operator', activeTaskId: 'task-1' }), /scope_denied/)
    assert.equal(f.sql.some(text => text.startsWith('INSERT')), false); assert.equal(f.rows().size, 0)
  }
})

test('K03 lifecycle, project, digest, unknown, symbol and non-record input refuse; nothing fabricates a ready cycle', () => {
  const p = principalWith()
  const base = { trigger: 'operator', status: 'x' }
  for (const extra of [{ contextLifecycleCycleId: '00000000-0000-4000-8000-000000000000' }, { contextLifecycleAction: 'compact' }, { projectPath: '/tmp' },
    { recentChanges: ['a'] }, { openBlockers: ['a'] }, { handoffs: ['a'] }, { staleRecoveryNote: 'a' }, { unknownSelector: true }, { [Symbol('hidden')]: true }, { status: undefined }]) {
    assert.throws(() => assertCoreCheckpointInput(p, { ...base, ...extra }), /scope_denied/)
  }
  for (const value of [null, [], 'text', 1, undefined]) assert.throws(() => assertCoreCheckpointInput(p, value), /scope_denied/)
  for (const trigger of [undefined, 'reset', 1]) assert.throws(() => assertCoreCheckpointInput(p, { trigger, status: 'x' }), /scope_denied/)
  assert.throws(() => assertCoreCheckpointInput(p, { trigger: 'operator', detail: 'everything', status: 'x' }), /scope_denied/)
})

test('K04 strict bounds refuse instead of normalizing, and redaction runs before hashing', () => {
  const p = principalWith()
  const refuse = (args: Record<string, unknown>) => assert.throws(() => assertCoreCheckpointInput(p, { trigger: 'operator', ...args }))
  refuse({ nextSteps: Array.from({ length: 33 }, (_, i) => `step ${i}`) })
  refuse({ nextSteps: ['x'.repeat(1001)] })
  refuse({ nextSteps: ['  '] }); refuse({ nextSteps: [42] }); refuse({ nextSteps: 'not-a-list' })
  // eslint-disable-next-line no-sparse-arrays
  refuse({ nextSteps: ['a', , 'b'] })
  refuse({ status: 'x'.repeat(2001) })
  refuse({ activeTaskId: 'x'.repeat(129) }); refuse({ activeTaskId: ' padded' }); refuse({ activeTaskId: 'line\nbreak' })
  refuse({ touchedFiles: Array.from({ length: 32 }, () => 'y'.repeat(1000)), nextSteps: Array.from({ length: 32 }, () => 'z'.repeat(1000)) })
  assert.ok(32 * 1000 > CORE_CHECKPOINT_MAX_BYTES)
  assert.throws(() => assertCoreCheckpointInput(p, { trigger: 'operator' }), /policy_denied/)
  const { payload } = assertCoreCheckpointInput(p, { trigger: 'operator', status: ' api_key=synthetic-example-value ', nextSteps: [' trimmed '] })
  assert.ok(!payload.status!.includes('synthetic-example-value'))
  assert.deepEqual(payload.nextSteps, ['trimmed'])
  // Redaction lengthens 'token=a' by 9 bytes; bounds apply after it, so write acceptance equals read validity.
  const entry = `${'x'.repeat(987)} token=a`
  assert.equal(Buffer.byteLength(entry), 995)
  refuse({ nextSteps: [entry] })
  refuse({ status: `${'x'.repeat(1992)} token=a` })
  const fits = assertCoreCheckpointInput(p, { trigger: 'operator', nextSteps: [`${'x'.repeat(978)} token=a`] }).payload.nextSteps[0]
  assert.equal(Buffer.byteLength(fits), 995); assert.ok(fits.endsWith('token=[REDACTED]'))
})

test('K04r a redacted in-bounds entry and status round-trip through the strict reader', async () => {
  const f = fixture()
  const p = principalWith()
  const { checkpoint } = await capture(f, p, { trigger: 'operator', status: `${'s'.repeat(1983)} token=a`, nextSteps: [`${'x'.repeat(978)} token=a`] })
  assert.ok(checkpoint.payload.status!.endsWith('token=[REDACTED]')); assert.equal(Buffer.byteLength(checkpoint.payload.status!), 2000)
  assert.deepEqual(await read(f, p), checkpoint)
})

test('K05 continuation:write is required to capture; work:read alone cannot write', async () => {
  const f = fixture()
  await assert.rejects(capture(f, principalWith(['work:read']), { trigger: 'operator', status: 'x' }), /scope_denied/)
  assert.equal(f.sql.some(text => text.startsWith('INSERT')), false)
  await assert.rejects(read(f, principalWith(['continuation:write'])), /scope_denied/)
})

test('K06 commit failure rolls back the row and audit; nothing reports written', async () => {
  const f = fixture()
  f.state.failCommit = true
  await assert.rejects(capture(f, principalWith(), { trigger: 'operator', status: 'x' }), /synthetic commit failure/)
  assert.equal(f.rows().size, 0); assert.deepEqual(f.audits(), [])
  f.state.failCommit = false
  assert.equal(await read(f, principalWith()), null)
})

test('K07s store round trip: absent, then the exact captured row with verified content and ownership hashes', async () => {
  const f = fixture()
  const p = principalWith()
  assert.equal(await read(f, p), null)
  const { checkpoint } = await capture(f, p, { trigger: 'pre_compact', status: 'resume', touchedFiles: ['a.ts'] })
  const back = await read(f, p)
  assert.deepEqual(back, checkpoint)
})

test('K08s corrupt, foreign, duplicate or hash-mismatched rows refuse the whole read, never absent', async () => {
  const p = principalWith()
  const tamper = async (change: (row: Record<string, any>) => void) => {
    const f = fixture()
    await capture(f, p, { trigger: 'operator', status: 'x' })
    change(f.rows().get('actor-a')!)
    await assert.rejects(read(f, p), /policy_denied/)
  }
  await tamper(row => { row.contentHash = 'f'.repeat(64) })
  await tamper(row => { row.ownershipHash = 'f'.repeat(64) })
  await tamper(row => { row.payload = { ...row.payload, status: 'changed' } })
  await tamper(row => { row.payload = { ...row.payload, extra: true } })
  await tamper(row => { row.payload = 'not-json-object' })
  await tamper(row => { row.checkpointTrigger = 'reset' })
  await tamper(row => { row.originSessionId = '' })
  await tamper(row => { row.updatedAt = 'not-a-time' })
  const f = fixture()
  await capture(f, p, { trigger: 'operator', status: 'x' })
  f.state.extraRows.push({ ...f.rows().get('actor-a')!, recordId: 'duplicate' })
  await assert.rejects(read(f, p), /policy_denied/)
})

test('K10 no legacy path: agent_checkpoint, the shared digest and lifecycle tables are never queried', async () => {
  const f = fixture()
  const p = principalWith()
  await capture(f, p, { trigger: 'operator', status: 'x', activeTaskId: 'task-1' })
  await read(f, p)
  assert.equal(f.sql.some(text => /agent_checkpoint\b|last_activity_digest|context_lifecycle/.test(text)), false)
})

test('K11 a later capture by the same actor replaces the current row; the earlier checkpoint id is no longer current', async () => {
  const f = fixture()
  const p = principalWith()
  const first = await capture(f, p, { trigger: 'operator', status: 'first' })
  const second = await capture(f, principalWith(undefined, 'session-b'), { trigger: 'operator', status: 'second' })
  assert.notEqual(first.checkpoint.recordId, second.checkpoint.recordId)
  const current = await read(f, p)
  assert.equal(current?.recordId, second.checkpoint.recordId); assert.equal(current?.payload.status, 'second'); assert.equal(current?.originSessionId, 'session-b')
  assert.equal(f.rows().size, 1)
  // Sequential fake transactions only: real PostgreSQL concurrent upsert ordering is not proven here.
})
