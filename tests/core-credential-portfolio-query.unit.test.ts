import assert from 'node:assert/strict'
import test from 'node:test'
import type pg from 'pg'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'
import { withCoreExecution } from '../src/core/credentials/execution-context.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'
import { queryCredentialPortfolioSnapshot } from '../src/core/credentials/portfolio-snapshot-query.js'
import { createCredentialPortfolioPostgresReader } from '../src/core/credentials/portfolio-postgres.js'

const principal: CorePrincipal = {
  credentialId: 'fixture', credentialExpiresAt: Number.MAX_SAFE_INTEGER, transportId: 'fixture', bindingGeneration: 1,
  actor: { installationId: 'fixture', workspaceId: 'example', namespace: 'work', agentId: 'a', runtimeSessionId: 's', family: 'codex', generation: 1, mode: 'core-credential' },
  scopes: [], roles: ['dev'], roleCeiling: ['dev']
}
const scope = { listId: 'work::workspace-example', workspaceId: 'example', namespace: 'work' }
const payload = { targetCount: 1, taskCount: 0, edgeCount: 0, rosterCount: 0, tasks: [], edges: [], roster: [] }
function client(log: Array<{ sql: string; args: unknown[] }>, count = '1') {
  return { async query(sql: string, args: unknown[] = []) {
    log.push({ sql, args })
    if (sql.includes('pg_settings')) return { rows: [{ configured_ms: '1000' }] }
    const bytes = Buffer.byteLength(JSON.stringify(payload))
    return { rows: [{ row_count: count, decoded_bytes: String(bytes), escaped_bytes: String(6 * bytes), payload }] }
  } } as unknown as pg.PoolClient
}
function run<T>(log: Array<{ sql: string; args: unknown[] }>, operation: () => Promise<T>, count = '1') {
  return withPostgresTransactionClient({} as pg.Pool, client(log, count), () => withCoreExecution(principal, operation))
}

test('dedicated snapshot query refuses absent principal and normalizes absent transaction', async () => {
  await assert.rejects(queryCredentialPortfolioSnapshot('SELECT 1', []), { name: 'CoreAuthError', message: 'authentication_required' })
  await assert.rejects(withCoreExecution(principal, () => queryCredentialPortfolioSnapshot('SELECT 1', [])), { name: 'CoreAuthError', message: 'policy_denied' })
})

test('authenticated adapter captures one query snapshot, pages without more queries, and fences closed contexts', async () => {
  const log: Array<{ sql: string; args: unknown[] }> = []
  const packet = await run(log, async () => {
    const reader = createCredentialPortfolioPostgresReader({ ttlMs: 500, now: () => 1000 })
    await assert.rejects(reader.snapshot({ ...scope, workspaceId: 'other' }), /scope_denied/)
    const snapshot = await reader.snapshot(scope)
    assert.equal(log.length, 2)
    assert.deepEqual(log[1].args, [scope.listId, scope.workspaceId, scope.namespace])
    assert.deepEqual((await reader.page(snapshot, 0, 128)).rows, [])
    assert.equal(log.length, 2)
    await assert.rejects(reader.page({ ...snapshot }, 0, 128), /policy_denied/)
    await assert.rejects(reader.snapshot(scope), /scope_denied/)
    return () => reader.page(snapshot, 0, 128)
  })
  await assert.rejects(packet.result(), /authentication_required/)
})

test('dedicated snapshot rejects multiple output rows and query failures without fallback', async () => {
  const log: Array<{ sql: string; args: unknown[] }> = []
  await assert.rejects(run(log, () => queryCredentialPortfolioSnapshot('SELECT 1', []), '2'), /policy_denied/)
  const throwing = { async query() { throw new Error('fixture transport failure') } } as unknown as pg.PoolClient
  await assert.rejects(withPostgresTransactionClient({} as pg.Pool, throwing,
    () => withCoreExecution(principal, () => queryCredentialPortfolioSnapshot('SELECT 1', []))), /policy_denied/)
})
