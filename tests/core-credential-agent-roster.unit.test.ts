import test from 'node:test'
import assert from 'node:assert/strict'
import { credentialAgentReaders, decodeCredentialAgentRoster } from '../src/core/credentials/agent-roster.js'
import { queryCredentialAgentRoster, CREDENTIAL_ROSTER_DECODED_BYTES } from '../src/core/credentials/agent-roster-query.js'
import { withCoreExecution } from '../src/core/credentials/execution-context.js'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'

const now = Date.parse('2026-10-19T08:00:00.000Z')
const stamp = new Date(now).toISOString()
const principal: CorePrincipal = { credentialId: 'synthetic', credentialExpiresAt: now + 60000, roleCeiling: ['dev'], actor: { installationId: 'i', workspaceId: 'w', namespace: 'work', agentId: 'a', runtimeSessionId: 's', family: 'codex', generation: 1, mode: 'core-credential' }, scopes: ['work:read'], roles: ['dev'], transportId: 't', bindingGeneration: 1 }
const row = (changes: Record<string, unknown> = {}): any => ({ id: 'a', workspaceId: 'w', namespace: 'work', family: 'codex', displayName: 'codex-a', roleJson: '["lead","dev","qa"]', sessionId: 's', isLead: 1, leadState: 'locked', status: 'active', model: 'synthetic-model', registeredAt: stamp, expiresAt: null, exitReason: null, metadataJson: '{"operatorCallsign":"cx-fixture","worktreePath":"/synthetic"}', agentUpdatedAt: stamp, sessionPid: null, sessionUpdatedAt: stamp, hasLiveTerminalBinding: 0, scopeValid: true, sessionEvidence: 'owned', sessionOwner: 'a', sessionWorkspace: 'w', sessionStatus: 'active', observation: null, ...changes })
const decode = (rows: any[], selector: any = { kind: 'registered' }) => decodeCredentialAgentRoster(rows, principal, selector, now, 1000)

test('complete canonical record presentation and caller role ceiling preserve peers and order', () => {
  const [actor, peer] = decode([row(), row({ id: 'b', sessionId: 'sb', sessionOwner: 'b', exitReason: 'operator_exit', status: 'transport_dead' })])
  assert.deepEqual(actor.roles, ['dev'])
  assert.equal(actor.isLead, false)
  assert.equal(actor.leadState, undefined)
  assert.equal(actor.displayName, 'cx-fixture')
  assert.equal(actor.logicalName, 'codex-a')
  assert.equal(actor.agentInstanceId, 'a')
  assert.equal(actor.model, 'synthetic-model')
  assert.equal(actor.worktreePath, '/synthetic')
  assert.equal(actor.lastHeartbeatAt, stamp)
  assert.deepEqual(peer.roles, ['lead', 'dev', 'qa'])
  assert.equal(peer.isLead, true)
  assert.equal(peer.exitReason, 'operator_exit')
  assert.ok(peer.endState)
})

test('positive PID requires exact fresh alive observation or binding, never heartbeat', () => {
  const observation = { agentId: 'a', sessionId: 's', pid: 123, workspaceId: 'w', namespace: 'work', result: 'alive', observedAt: now }
  assert.equal(decode([row({ sessionPid: 123 })])[0].isLive, false)
  assert.equal(decode([row({ sessionPid: 123, observation })])[0].livenessSignal, 'pid')
  for (const change of [{ result: 'dead' }, { result: 'unknown' }, { sessionId: 'old' }, { pid: 124 }, { workspaceId: 'other' }, { namespace: 'other' }, { observedAt: now + 1 }, { observedAt: now - 180000 }]) {
    assert.equal(decode([row({ sessionPid: 123, observation: { ...observation, ...change } })])[0].isLive, false)
  }
  assert.equal(decode([row({ sessionPid: 123, hasLiveTerminalBinding: 1 })])[0].livenessSignal, 'stale_binding')
})

test('no-PID TTL boundary, expired state and active historical option remain explicit', () => {
  const stale = row({ sessionUpdatedAt: new Date(now - 1000).toISOString() })
  assert.equal(decode([stale])[0].isLive, false)
  assert.equal(decode([row({ status: 'expired' })], { kind: 'registered', includeEnded: true })[0].isLive, false)
  assert.equal(decode([stale], { kind: 'active' }).length, 0)
  assert.equal(decode([stale], { kind: 'active', includeHistoricalRoster: true }).length, 1)
  assert.equal(decode([row({ agentUpdatedAt: new Date(now - 1000).toISOString() })], { kind: 'active' }).length, 0)
  assert.equal(decode([row()], { kind: 'session', sessionId: 's' }).length, 1)
})

test('scope, duplicate, malformed full record and caps refuse without partial output', () => {
  for (const change of [{ scopeValid: false }, { workspaceId: 'foreign' }, { namespace: 'foreign' }, { sessionOwner: 'b' }, { sessionWorkspace: 'foreign' }, { sessionId: 'old' }, { family: 'claude' }, { roleJson: '{}' }, { metadataJson: '{' }, { model: 123 }, { registeredAt: 'bad' }]) {
    assert.throws(() => decode([row(change), row({ id: 'b', sessionId: 'sb', sessionOwner: 'b' })]), /policy_denied/)
  }
  assert.throws(() => decode([row(), row()]), /policy_denied/)
  assert.throws(() => decode(Array.from({ length: 257 }, (_, i) => row({ id: String(i), sessionOwner: String(i) }))), /policy_denied/)
  assert.throws(() => decode([row()], { kind: 'session', sessionId: 'foreign' }), /policy_denied/)
})

function fake(rows = [row()], budget: Record<string, unknown> = {}) {
  const calls: { sql: string; args: unknown[] }[] = []
  const client = { query: async (sql: string, args: unknown[] = []) => {
    calls.push({ sql, args })
    const bytes = Buffer.byteLength(JSON.stringify(rows))
    return { rows: sql.includes('pg_settings') ? [{ configured_ms: '1000' }] : [{ row_count: String(rows.length), decoded_bytes: String(bytes), escaped_bytes: String(6 * bytes), payload: rows, ...budget }] }
  } }
  const run = (operation: () => Promise<unknown>) => withPostgresTransactionClient({} as any, client as any, () => withCoreExecution(principal, operation))
  return { calls, run }
}

test('all four readers use same fake authenticated client, bound selectors and full bounded projection', async () => {
  const f = fake()
  const readers = credentialAgentReaders(principal, 1000)
  await f.run(async () => {
    assert.ok(await readers.getAgentInstanceByIdAsync('a'))
    await readers.listRegisteredAgentsAsync('w', { includeEnded: true })
    await readers.listActiveAgentInstancesAsync('w', { includeHistoricalRoster: true })
    await readers.listActiveAgentInstancesBySessionAsync('w', 's')
  })
  const reads = f.calls.filter(call => !call.sql.includes('pg_settings'))
  assert.equal(reads.length, 4)
  assert.deepEqual(reads.map(call => call.args), [['w', 'work', 'id', 'a', false], ['w', 'work', 'registered', null, true], ['w', 'work', 'active', null, false], ['w', 'work', 'session', 's', false]])
  for (const call of reads) {
    assert.match(call.sql, /LIMIT 257/)
    assert.match(call.sql, /core_portfolio_observations/)
    assert.match(call.sql, /ORDER BY ai.registered_at ASC/)
    assert.match(call.sql, /exitReason/)
  }
})

test('missing context, wrong scope and budget overflow refuse before returning records', async () => {
  const readers = credentialAgentReaders(principal, 1000)
  await assert.rejects(readers.listRegisteredAgentsAsync('w'), /authentication_required/)
  const f = fake()
  await assert.rejects(f.run(() => readers.listRegisteredAgentsAsync('foreign')), /scope_denied/)
  assert.equal(f.calls.length, 0)
  const overflow = fake([], { row_count: '257', payload: null })
  await assert.rejects(overflow.run(() => readers.listRegisteredAgentsAsync('w')), /policy_denied/)
  const bytes = fake([], { decoded_bytes: '1048577', escaped_bytes: String(6 * 1048577), payload: null })
  await assert.rejects(bytes.run(() => readers.listRegisteredAgentsAsync('w')), /policy_denied/)
})


test('historical predecessor retains attribution with no inherited successor liveness', () => {
  // This is the projection produced by the owned-session SQL join when the old
  // session ID now belongs to a successor. No successor PID/metadata is exposed.
  const predecessor = row({ id: 'old', status: 'transport_dead', sessionId: 's', sessionEvidence: 'missing_or_foreign', sessionOwner: null, sessionWorkspace: null, sessionStatus: null, sessionPid: null, sessionUpdatedAt: null, observation: null, hasLiveTerminalBinding: 0, exitReason: 'session-superseded' })
  const [old, successor] = decode([predecessor, row()])
  assert.equal(old.id, 'old')
  assert.equal(old.sessionId, 's')
  assert.deepEqual(old.roles, ['lead', 'dev', 'qa'])
  assert.equal(old.isLive, false)
  assert.equal(old.livenessSignal, 'stale')
  assert.equal(old.endState, 'closed')
  assert.equal(successor.id, 'a')
  assert.equal(successor.isLive, true)
  assert.equal(decode([predecessor], { kind: 'id', id: 'old' })[0].id, 'old')
  assert.equal(decode([{ ...predecessor, status: 'expired' }], { kind: 'registered', includeEnded: true })[0].isLive, false)
  assert.equal(decode([row({ id: 'idle', status: 'idle', sessionOwner: 'idle' })])[0].isLive, true)
  for (const change of [{ status: 'active' }, { id: 'a' }, { hasLiveTerminalBinding: 1 }, { sessionUpdatedAt: stamp }, { sessionPid: 123 }]) {
    assert.throws(() => decode([{ ...predecessor, ...change }]), /policy_denied/)
  }
  const noSession = row({ id: 'peer', sessionId: null, sessionEvidence: 'none', sessionOwner: null, sessionWorkspace: null, sessionStatus: null, sessionPid: null, sessionUpdatedAt: null })
  assert.equal(decode([noSession])[0].isLive, false)
  assert.throws(() => decode([{ ...noSession, id: 'a' }]), /policy_denied/)
})

test('active roster membership retains recorded owned PID independently of observation liveness', () => {
  const [record] = decode([row({ sessionPid: 123, observation: null, sessionUpdatedAt: new Date(now - 1000).toISOString(), agentUpdatedAt: new Date(now - 1000).toISOString() })], { kind: 'active' })
  assert.equal(record.id, 'a')
  assert.equal(record.isLive, false)
  assert.equal(record.livenessSignal, 'stale')
  assert.equal(decode([row({ sessionPid: 0 })], { kind: 'active' }).length, 1)
})

test('256 complete records with escaped metadata fit dedicated budget and retain every field', async () => {
  const metadata = { operatorCallsign: 'cx-fixture', worktreePath: '/synthetic', note: ('escaped\\quote"\n\t').repeat(80) }
  const rows = Array.from({ length: 256 }, (_, i) => row({ id: `peer-${i}`, sessionId: `session-${i}`, sessionOwner: `peer-${i}`, metadataJson: JSON.stringify(metadata) }))
  const decodedBytes = Buffer.byteLength(JSON.stringify(rows))
  assert.ok(decodedBytes > 128 * 1024)
  assert.ok(decodedBytes < CREDENTIAL_ROSTER_DECODED_BYTES)
  const f = fake(rows)
  const result = await f.run(() => credentialAgentReaders(principal, 1000).listRegisteredAgentsAsync('w')) as any
  assert.equal(result.result.length, 256)
  assert.deepEqual(result.result.map((a: any) => a.id), rows.map(a => a.id))
  for (const record of result.result) {
    assert.equal(record.model, 'synthetic-model')
    assert.deepEqual(record.metadata, metadata)
    assert.deepEqual(record.roles, ['lead', 'dev', 'qa'])
    assert.equal(record.worktreePath, '/synthetic')
  }
  const query = f.calls.find(call => !call.sql.includes('pg_settings'))!
  assert.match(query.sql, /bytes <= 1048576/)
  assert.match(query.sql, /6 \* bytes <= 6291456/)
  assert.match(query.sql, /s.id = ai.session_id AND s.agent_id = ai.id AND s.workspace_id = ai.workspace_id/)
  assert.match(query.sql, /missing_or_foreign/)
  assert.match(f.calls[0].sql, /LEAST\(setting::bigint, 1000\)/)
})

test('dedicated query independently refuses JS payload overflow and dishonest byte receipts', async () => {
  for (const budget of [{ escaped_bytes: '6291457' }, { decoded_bytes: '2', escaped_bytes: '12' }]) {
    const f = fake([row()], budget)
    await assert.rejects(f.run(() => credentialAgentReaders(principal, 1000).listRegisteredAgentsAsync('w')), /policy_denied/)
  }
  const huge = fake([row({ metadataJson: JSON.stringify({ note: 'x'.repeat(CREDENTIAL_ROSTER_DECODED_BYTES) }) })], { decoded_bytes: '1024', escaped_bytes: '6144' })
  await assert.rejects(huge.run(() => credentialAgentReaders(principal, 1000).listRegisteredAgentsAsync('w')), /policy_denied/)
  await assert.rejects(queryCredentialAgentRoster('unused without context', []), /authentication_required/)
})
