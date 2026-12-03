import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveCorePostgresTarget } from '../src/core/credentials/postgres-targets.js'
import { PostgresCredentialTransaction } from '../src/core/credentials/postgres-store.js'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'

test('target resolver uses existing relational workspace ownership and rejects malformed/conflicting persisted scope', async () => {
  let rows: any[] = [{ workspace_id: 'workspace-a', namespace: 'work', metadata_scope_valid: true }]
  const calls: { sql: string; args: any[] }[] = []
  const client = { query: async (sql: string, args: any[]) => { calls.push({ sql, args }); return sql.includes("set_config('statement_timeout'") ? { rows: [{ configured_ms: '1000' }] } : { rows, rowCount: rows.length } } }
  const run = (kind: string, id = 'synthetic-id') => withPostgresTransactionClient({} as any, client as any, () => resolveCorePostgresTarget(new PostgresCredentialTransaction('i'), kind, id))
  for (const kind of ['task', 'summary', 'finding', 'list', 'agent']) {
    assert.deepEqual(await run(kind), { workspaceId: 'workspace-a', namespace: 'work' })
    assert.match(calls.at(-1)!.sql, /JOIN workspaces/)
    assert.match(calls.at(-1)!.sql, /FOR SHARE OF/)
    assert.deepEqual(calls.at(-1)!.args, ['synthetic-id'])
    assert.match(calls.at(-1)!.sql, /IS JSON OBJECT/)
    assert.match(calls.at(-1)!.sql, /json_typeof/)
    assert.match(calls.at(-1)!.sql, /LIMIT 2/)
    assert.doesNotMatch(calls.at(-1)!.sql, / AS object_metadata| AS list_metadata/)
  }
  // SQL now validates malformed/non-object/conflicting metadata before any
  // body enters the client; exercise rejection of its strict boolean verdict.
  for (const verdict of [false, null, undefined, 'true', 1]) {
    rows[0].metadata_scope_valid = verdict
    await assert.rejects(run('task'), /scope_denied/)
    await assert.rejects(run('finding'), /scope_denied/)
    await assert.rejects(run('list'), /scope_denied/)
  }
  rows = []
  assert.equal(await run('task', 'public-nonexistent-id'), null)
  const count = calls.length
  await assert.rejects(run('unclassified'), /scope_denied/)
  assert.equal(calls.length, count)
})
