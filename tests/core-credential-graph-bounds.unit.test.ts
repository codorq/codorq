import test from 'node:test'
import assert from 'node:assert/strict'
import { getTaskGraphAsync, type TaskGraphDeps } from '../src/core/task-graph-records.js'
import { withCoreExecution } from '../src/core/credentials/execution-context.js'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'
import { CORE_QUERY_MAX_ROWS, CoreQueryLimitError } from '../src/core/credentials/bounded-query.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'

const principal: CorePrincipal = { credentialId: 'synthetic', credentialExpiresAt: 9999999999999, roleCeiling: ['dev'], actor: { installationId: 'i', workspaceId: 'w', namespace: 'work', agentId: 'a', runtimeSessionId: 's', family: 'codex', generation: 1, mode: 'core-credential' }, scopes: ['work:read'], roles: ['dev'], transportId: 't', bindingGeneration: 1 }
const listId = 'work::workspace-w'
const collections = ['list', 'tasks', 'dependencies', 'releases']
const list = { id: listId, title: 'Synthetic graph', agent: 'codex', projectPath: null, tags: '[]', createdAt: '2026-10-25T00:00:00.000Z', updatedAt: '2026-10-25T00:00:00.000Z', metadataJson: '{}' }

function fixture(overflow?: string, absentList = false, mismatch?: string) {
  const seen: string[] = []
  const client = { query: async (sql: string, args?: unknown[]) => {
    if (sql.includes('set_config')) return { rows: [{ configured_ms: '1000' }] }
    const name = collections.find(value => sql.includes(`/* core_graph_${value} */`))
    assert.ok(name, 'only bounded credential collection SQL reaches this client')
    seen.push(name)
    assert.deepEqual(args, [listId, 'w', 'work'])
    assert.match(sql, /LIMIT 257/)
    assert.match(sql, /JOIN workspaces w/)
    assert.match(sql, /w\.id = \$2 AND w\.namespace = \$3/)
    assert.match(sql, /jsonb_typeof/)
    const payload = name === 'list' && !absentList ? [list] : name === mismatch ? [{ id: 'foreign-metadata-blocker', metadataJson: '{"workspaceId":"foreign"}', scopeValid: false }, ...(name === 'tasks' ? [{ id: 'dependent', status: 'blocked', scopeValid: true }] : [])] : []
    return { rows: [{ row_count: String(name === overflow ? CORE_QUERY_MAX_ROWS + 1 : payload.length), byte_count: '100', payload: name === overflow ? null : payload }] }
  } }
  const deps = { namespace: 'work', adapter: { engine: 'postgres', requirePostgres: () => assert.fail('credential branch must not acquire a pool') } } as unknown as TaskGraphDeps
  const run = (id = listId, options = {}) => withPostgresTransactionClient({} as any, client as any, () => withCoreExecution(principal, () => getTaskGraphAsync(deps, id, options)))
  return { run, seen, deps }
}

test('credential graph reads all four bounded collections on the exact injected client', async () => {
  const f = fixture()
  const { result } = await f.run()
  assert.equal(result.list?.id, listId)
  assert.deepEqual(result.tasks, [])
  assert.deepEqual(f.seen, collections)
})

for (const collection of collections) {
  test(`credential graph ${collection} overflow rejects the whole graph without subsequent reads`, async () => {
    const f = fixture(collection)
    await assert.rejects(f.run(), error => error instanceof CoreQueryLimitError && /core_query_limit: graph/.test(error.message))
    assert.deepEqual(f.seen, collections.slice(0, collections.indexOf(collection) + 1))
  })
}

test('credential graph refuses foreign list and lead-wake before collection reads', async () => {
  const f = fixture()
  await assert.rejects(f.run('work::workspace-foreign'), /scope_denied/)
  await assert.rejects(f.run(listId, { leadWake: {} }), /policy_denied/)
  assert.deepEqual(f.seen, [])
})

test('credential graph refuses a SQLite adapter without a collection read', async () => {
  const f = fixture()
  Object.assign(f.deps.adapter, { engine: 'sqlite' })
  await assert.rejects(f.run(), /policy_denied/)
  assert.deepEqual(f.seen, [])
})

test('credential graph requires exactly one owned list row', async () => {
  const f = fixture(undefined, true)
  await assert.rejects(f.run(), /scope_denied/)
  assert.deepEqual(f.seen, ['list'])
})

test('legacy PostgreSQL graph retains its pool query path without credential bounds', async () => {
  const sql: string[] = []
  const pool = { query: async (text: string) => { sql.push(text); return { rows: [] } } }
  const deps = { namespace: 'work', adapter: { engine: 'postgres', requirePostgres: () => pool } } as unknown as TaskGraphDeps
  const graph = await getTaskGraphAsync(deps, listId)
  assert.equal(graph.list, null)
  assert.deepEqual(graph.tasks, [])
  assert.ok(sql.length >= 3)
  assert.ok(sql.every(text => !text.includes('core_graph_') && !text.includes('core_budget')))
})

for (const collection of ['tasks', 'dependencies', 'releases']) {
  test(`credential graph refuses metadata-mismatched ${collection} instead of returning a partial graph`, async () => {
    const f = fixture(undefined, false, collection)
    await assert.rejects(f.run(), /scope_denied/)
    assert.deepEqual(f.seen, collections.slice(0, collections.indexOf(collection) + 1))
  })
}
