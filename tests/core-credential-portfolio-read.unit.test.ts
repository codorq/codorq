import assert from 'node:assert/strict'
import test from 'node:test'
import type pg from 'pg'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'
import { withCoreExecution } from '../src/core/credentials/execution-context.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'
import { readCoreCredentialPortfolio } from '../src/core/credentials/portfolio-read.js'

const principal: CorePrincipal = {
  credentialId: 'fixture', credentialExpiresAt: Number.MAX_SAFE_INTEGER, transportId: 'fixture', bindingGeneration: 1,
  actor: { installationId: 'fixture', workspaceId: 'example', namespace: 'work', agentId: 'a', runtimeSessionId: 's', family: 'codex', generation: 1, mode: 'core-credential' },
  scopes: [], roles: ['dev'], roleCeiling: ['dev']
}
const input = { listId: 'work::workspace-example', workspaceId: 'example' }
function fixture() {
  return { targetCount: 1, taskCount: 1, edgeCount: 0, rosterCount: 1,
    tasks: [{ id: 'task', listId: input.listId, title: 'task', status: 'ready', priority: 2,
      updatedAt: '1970-01-01T00:00:00Z', metadataPresent: true, scopeValid: true, metadata: { assignedAgentId: 'worker' } }],
    edges: [], roster: [{ id: 'worker', status: 'active', scopeValid: true, sessionPid: null,
      sessionUpdatedAt: '1970-01-01T00:00:00.500Z', hasLiveTerminalBinding: false }] }
}
function run<T>(operation: () => Promise<T>, payload = fixture(), calls: string[] = []) {
  const client = { async query(sql: string) {
    calls.push(sql)
    if (sql.includes('pg_settings')) return { rows: [{ configured_ms: '1000' }] }
    const bytes = Buffer.byteLength(JSON.stringify(payload))
    return { rows: [{ row_count: '1', decoded_bytes: String(bytes), escaped_bytes: String(6 * bytes), payload }] }
  } } as unknown as pg.PoolClient
  return withPostgresTransactionClient({} as pg.Pool, client, () => withCoreExecution(principal, operation))
}

test('thin portfolio reader uses supplied configured TTL without a second default', async () => {
  const short = await run(() => readCoreCredentialPortfolio(input, { engine: 'postgres', agentHeartbeatTtlMs: 500, now: () => 1000 }))
  const long = await run(() => readCoreCredentialPortfolio(input, { engine: 'postgres', agentHeartbeatTtlMs: 501, now: () => 1000 }))
  assert.equal(short.result.staleAssignments.length, 1)
  assert.equal(long.result.staleAssignments.length, 0)
})

test('thin reader refuses missing authority, wrong scope/engine and invalid TTL before query', async () => {
  await assert.rejects(readCoreCredentialPortfolio(input, { engine: 'postgres', agentHeartbeatTtlMs: 500 }), /authentication_required/)
  const calls: string[] = []
  await assert.rejects(run(() => readCoreCredentialPortfolio({ ...input, workspaceId: 'other' }, { engine: 'postgres', agentHeartbeatTtlMs: 500 }), fixture(), calls), /scope_denied/)
  await assert.rejects(run(() => readCoreCredentialPortfolio(input, { engine: 'sqlite', agentHeartbeatTtlMs: 500 }), fixture(), calls), /policy_denied/)
  await assert.rejects(run(() => readCoreCredentialPortfolio(input, { engine: 'postgres', agentHeartbeatTtlMs: 0 }), fixture(), calls), /policy_denied/)
  assert.equal(calls.length, 0)
})

test('thin portfolio positive-PID missing observation uses binding only and ignores fresh heartbeat', async () => {
  const payload = fixture(); payload.roster[0].sessionPid = 42 as never
  payload.roster[0].sessionUpdatedAt = new Date(1000).toISOString()
  const calls: string[] = []
  const read = () => run(() => readCoreCredentialPortfolio(input, { engine: 'postgres', agentHeartbeatTtlMs: 500, now: () => 1000 }), payload, calls)
  const unbound = await read()
  assert.equal(unbound.result.staleAssignments.length, 1)
  payload.roster[0].hasLiveTerminalBinding = true
  const bound = await read()
  assert.equal(bound.result.staleAssignments.length, 0)
  assert.equal(calls.filter(sql => sql.includes('core_portfolio_snapshot')).length, 2)
  assert.equal(calls.length, 4) // Only configured timeout + credential snapshot per read.
})
