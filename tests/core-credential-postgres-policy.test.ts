import test from 'node:test'
import assert from 'node:assert/strict'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'
import { PostgresCredentialTransaction } from '../src/core/credentials/postgres-store.js'
import { materializeCoreSession, readCurrentCoreActorPolicy, bindCurrentCoreSession } from '../src/core/credentials/postgres-policy.js'
import type { CoreActor, CoreCredential } from '../src/core/credentials/types.js'

const actor: CoreActor = { installationId: 'test-installation', workspaceId: 'workspace-a', namespace: 'work', agentId: 'actor-a', runtimeSessionId: 'session-a', family: 'codex', generation: 1, mode: 'core-credential' }
const credential: CoreCredential = { id: 'synthetic-public-credential', installationGeneration: 1, state: 'active', tokenHash: 'a'.repeat(64), actor, scopes: ['work:read'], roleCeiling: ['dev'], issuedAt: 1, expiresAt: 2, revokedAt: null, enrollmentId: 'synthetic-enrollment', predecessorId: null, issuerPermissions: { createActor: false, takeover: false }, transportId: null, bindingGeneration: 0 }

function fixture() {
  const calls: string[] = []
  const parameters: unknown[][] = []
  const rows = {
    workspace: { id: actor.workspaceId, namespace: 'work', status: 'active', metadata_json: '{}' },
    global: { value: '{}' },
    agent: { id: actor.agentId, workspace_id: actor.workspaceId, family: actor.family, role_json: '["dev"]', session_id: actor.runtimeSessionId, status: 'active', unexpired: true } as Record<string, unknown> | null,
    session: { id: actor.runtimeSessionId, workspace_id: actor.workspaceId, agent_id: actor.agentId, status: 'active' } as Record<string, unknown> | null,
    currentActor: { ...actor } as CoreActor | null,
    bindingChanges: 1
  }
  const client = { query: async (sql: string, args: unknown[] = []) => {
    calls.push(sql)
    parameters.push(args)
    if (sql.includes("set_config('statement_timeout'")) return { rows: [{ configured_ms: '1000' }] }
    if (sql.startsWith('UPDATE sessions SET mcp_transport_session_id = $1')) return { rows: rows.bindingChanges ? [{ id: actor.runtimeSessionId }] : [], rowCount: rows.bindingChanges }
    const row = sql.includes('FROM workspaces') ? rows.workspace : sql.includes('FROM schema_meta') ? rows.global : sql.includes('FROM agent_instances') ? rows.agent : sql.includes('FROM sessions') ? rows.session : sql.includes('FROM core_auth_actors') ? rows.currentActor && { record: rows.currentActor } : null
    if (sql.includes('core_registry_rows AS MATERIALIZED')) {
      const payload = row ? [row] : []
      return { rows: [{ row_count: String(payload.length), byte_count: String(Buffer.byteLength(JSON.stringify(payload)) * 6), payload }] }
    }
    if (sql.includes('core_policy_rows AS MATERIALIZED')) {
      const payload = row ? [{ ...row, metadata_valid: true }] : []
      return { rows: [{ row_count: String(payload.length), byte_count: String(Buffer.byteLength(JSON.stringify(payload)) * 6), payload }] }
    }
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
  } }
  const pool = {} as any
  const run = <T>(operation: (tx: PostgresCredentialTransaction) => Promise<T>) => withPostgresTransactionClient(pool, client as any, () => operation(new PostgresCredentialTransaction(actor.installationId)))
  return { rows, calls, parameters, run }
}

test('current policy uses locked workspace/global/actor/session rows with no terminal requirement or policy cache', async () => {
  const f = fixture()
  const current = await f.run(tx => readCurrentCoreActorPolicy(tx, actor))
  assert.equal(current.active, true)
  assert.equal(current.familyEnabled, true)
  assert.equal(current.namespace, 'work')
  assert.deepEqual(current.roles, ['dev'])
  assert.equal(f.calls.length, 6)
  assert.match(f.calls[0], /set_config/)
  assert.match(f.calls[1], /pg_advisory_xact_lock_shared/)
  assert.ok(f.calls.slice(2, 4).every(sql => sql.includes('FOR SHARE')))
  assert.ok(f.calls.slice(4).every(sql => sql.includes('FOR UPDATE')))
  assert.ok(f.calls.slice(2).every(sql => sql.includes('core_policy_rows AS MATERIALIZED')))
  f.rows.global.value = '{"codex":{"enabled":false}}'
  const paused = await f.run(tx => readCurrentCoreActorPolicy(tx, actor))
  assert.equal(paused.familyEnabled, false)
  f.rows.workspace.namespace = 'foreign'
  await assert.rejects(f.run(tx => readCurrentCoreActorPolicy(tx, actor)), /policy_denied/)
})

test('transport binding locks fresh policy and CAS-updates the same runtime session without liveness or identity creation', async () => {
  const f = fixture()
  const bound = { ...credential, transportId: 'new-transport', bindingGeneration: 2 }
  await f.run(tx => bindCurrentCoreSession(tx, bound, 'prior-transport'))
  const sql = f.calls.at(-1)!
  assert.match(sql, /mcp_transport_session_id IS NOT DISTINCT FROM \$5/)
  assert.equal(sql.includes('last_heartbeat_at'), false)
  assert.equal(sql.includes('INSERT'), false)
  assert.deepEqual(f.parameters.at(-1), ['new-transport', actor.runtimeSessionId, actor.agentId, actor.workspaceId, 'prior-transport'])
  f.rows.bindingChanges = 0
  await assert.rejects(f.run(tx => bindCurrentCoreSession(tx, bound, 'stale-transport')), /binding_conflict/)
  f.rows.bindingChanges = 1
  f.rows.global.value = '{"codex":{"enabled":false}}'
  await assert.rejects(f.run(tx => bindCurrentCoreSession(tx, bound, 'prior-transport')), /policy_denied/)
})

test('fresh family and agent pauses are independent; workspace drain preserves scoped handoff access', async () => {
  const f = fixture()
  f.rows.workspace.metadata_json = '{"familyPauses":{"codex":{"paused":true}}}'
  assert.equal((await f.run(tx => readCurrentCoreActorPolicy(tx, actor))).familyEnabled, false)
  f.rows.workspace.metadata_json = '{}'
  f.rows.agent!.metadata_json = '{"paused":true}'
  assert.equal((await f.run(tx => readCurrentCoreActorPolicy(tx, actor))).active, false)
  await assert.rejects(f.run(tx => materializeCoreSession(tx, credential)), /enrollment_denied/)
  f.rows.agent!.metadata_json = '{}'
  f.rows.workspace.status = 'draining'
  assert.equal((await f.run(tx => readCurrentCoreActorPolicy(tx, actor))).workspaceAvailable, true)
  await assert.rejects(f.run(tx => materializeCoreSession(tx, credential)), /policy_denied/)
  f.rows.workspace.status = 'archived'
  assert.equal((await f.run(tx => readCurrentCoreActorPolicy(tx, actor))).workspaceAvailable, false)
})

test('private session materialization requires explicit takeover for legacy identities and never copies task claims', async () => {
  const f = fixture()
  f.rows.currentActor = null
  await assert.rejects(f.run(tx => materializeCoreSession(tx, credential)), /enrollment_denied/)
  assert.ok(f.calls.every(sql => !sql.startsWith('UPDATE') && !sql.startsWith('INSERT')))
  f.calls.length = 0
  await f.run(tx => materializeCoreSession(tx, { ...credential, issuerPermissions: { createActor: false, takeover: true } }))
  assert.ok(f.calls.some(sql => sql.startsWith('UPDATE sessions')))
  assert.ok(f.calls.some(sql => sql.startsWith('UPDATE agent_instances')))
  assert.ok(f.calls.every(sql => !/\b(tasks|review_findings|qa_results)\b/.test(sql)))
  f.rows.agent!.session_id = 'legacy-predecessor-session'
  assert.deepEqual(await f.run(tx => materializeCoreSession(tx, { ...credential, issuerPermissions: { createActor: false, takeover: true } })), { previousRuntimeSessionId: 'legacy-predecessor-session' })
})

test('private creation, role ceilings and occupied sessions cannot be authorized by public selectors alone', async () => {
  const f = fixture()
  f.rows.agent = null
  f.rows.currentActor = null
  await assert.rejects(f.run(tx => materializeCoreSession(tx, credential)), /enrollment_denied/)
  f.rows.session = null
  f.calls.length = 0
  await f.run(tx => materializeCoreSession(tx, { ...credential, issuerPermissions: { createActor: true, takeover: false } }))
  assert.ok(f.calls.some(sql => sql.startsWith('INSERT INTO agent_instances')))
  assert.ok(f.calls.some(sql => sql.startsWith('INSERT INTO sessions')))
  const occupied = fixture()
  occupied.rows.session!.agent_id = 'foreign-actor'
  await assert.rejects(occupied.run(tx => materializeCoreSession(tx, credential)), /enrollment_denied/)
  assert.ok(occupied.calls.every(sql => !sql.startsWith('UPDATE') && !sql.startsWith('INSERT')))
  const ceiling = fixture()
  await assert.rejects(ceiling.run(tx => materializeCoreSession(tx, { ...credential, roleCeiling: ['qa'] })), /enrollment_denied/)
})

test('core enrollment preserves unrelated metadata, removes native controller proof and replaces terminal reservations as data', async () => {
  const f = fixture()
  f.rows.session!.metadata_json = JSON.stringify({ namespace: 'work', primaryPaneId: '%synthetic', pid: 123, processStartTime: 'synthetic-start', unrelated: 'keep' })
  f.rows.agent!.metadata_json = JSON.stringify({ unrelated: 'keep', terminalMode: 'manual' })
  await f.run(tx => materializeCoreSession(tx, credential))
  const index = f.calls.findIndex(sql => sql.startsWith('UPDATE sessions'))
  assert.match(f.calls[index], /pid = NULL, process_start_time = NULL/)
  assert.equal(f.parameters[index][1], 'core:test-installation')
  const sessionMetadata = JSON.parse(String(f.parameters[index][2]))
  assert.equal(sessionMetadata.unrelated, 'keep')
  assert.equal(sessionMetadata.primaryPaneId, undefined)
  assert.equal(sessionMetadata.previousTerminalController.primaryPaneId, '%synthetic')
  const agentIndex = f.calls.findIndex(sql => sql.startsWith('UPDATE agent_instances'))
  const agentMetadata = JSON.parse(String(f.parameters[agentIndex][2]))
  assert.equal(agentMetadata.unrelated, 'keep')
  assert.equal(agentMetadata.nonTerminal, true)
  assert.equal(agentMetadata.terminalMode, 'none')
  assert.ok(f.calls.some(sql => sql.startsWith("UPDATE terminal_bindings SET status = 'replaced'")))
})

test('bounded policy reads retain canonical global ceilings workspace overrides and pause representations', async () => {
  const f = fixture()
  for (const [global, workspace, enabled] of [
    ['{"codex":{"enabled":false}}', '{"agentFamilyPolicy":{"codex":{"mode":"enabled"}}}', false],
    ['{}', '{"agentFamilyPolicy":{"codex":{"mode":"disabled"}}}', false],
    ['{}', '{"familyPauses":{"codex":true}}', false],
    ['{}', '{"familyPauses":{"codex":{"paused":true,"until":"2000-01-01"}}}', false],
    ['{}', '{"familyPauses":{"codex":{"paused":"true"}}}', true],
    ['{"codex":{"enabled":"false"}}', '{"agentFamilyPolicy":{"codex":{"mode":"invalid"}}}', true]
  ] as const) {
    f.rows.global.value = global
    f.rows.workspace.metadata_json = workspace
    assert.equal((await f.run(tx => readCurrentCoreActorPolicy(tx, actor))).familyEnabled, enabled)
  }
  assert.ok(f.calls.some(sql => sql.includes("'agentFamilyPolicy', metadata_json::json")))
  assert.ok(f.calls.some(sql => sql.includes("'familyPauses', metadata_json::json")))
  assert.ok(f.calls.some(sql => sql.includes("'paused', metadata_json::json")))
  assert.ok(f.calls.some(sql => sql.includes("'codex', value::json")))
})

test('private materialization refuses oversized full metadata before writes instead of dropping unrelated fields', async () => {
  for (const target of ['agent', 'session'] as const) {
    const f = fixture()
    f.rows[target]!.metadata_json = JSON.stringify({ unrelated: 'x'.repeat(128 * 1024) })
    await assert.rejects(f.run(tx => materializeCoreSession(tx, credential)), /policy_denied/)
    assert.ok(f.calls.every(sql => !sql.startsWith('UPDATE') && !sql.startsWith('INSERT')))
    const read = f.calls.find(sql => sql.includes(`FROM ${target === 'agent' ? 'agent_instances' : 'sessions'}`))!
    assert.match(read, /core_policy_rows AS MATERIALIZED/)
  }
})
