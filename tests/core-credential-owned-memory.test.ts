import test from 'node:test'
import assert from 'node:assert/strict'
import { OwnedCoreMemoryStore } from '../src/core/credentials/owned-memory.js'
import { OwnedCoreTools } from '../src/core/credentials/owned-tools.js'
import { PostgresCredentialStore } from '../src/core/credentials/postgres-store.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'

const principal: CorePrincipal = { credentialId: 'synthetic-credential', credentialExpiresAt: Date.now() + 60000, roleCeiling: ['dev'], actor: { installationId: 'installation-a', workspaceId: 'workspace-a', namespace: 'work', agentId: 'actor-a', runtimeSessionId: 'session-a', family: 'codex', generation: 1, mode: 'core-credential' }, scopes: ['memory:read', 'memory:write'], roles: ['dev'], transportId: 'transport-a', bindingGeneration: 1 }

function fixture() {
  let rows = new Map<string, Record<string, any>>()
  let versions: unknown[][] = []
  const pool = { connect: async () => {
    let pending = structuredClone(rows)
    let pendingVersions = structuredClone(versions)
    return { query: async (sql: string, args: any[] = []) => {
      if (sql === 'BEGIN' || sql === 'BEGIN ISOLATION LEVEL READ COMMITTED' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 }
      if (sql === 'COMMIT') { rows = pending; versions = pendingVersions; return { rows: [], rowCount: 0 } }
      if (sql.includes("set_config('statement_timeout'")) return { rows: [{ configured_ms: '1000' }], rowCount: 1 }
      if (sql.startsWith('SELECT format')) return { rows: [{ format: 1, minimum_reader: 1, restore_generation: 1 }], rowCount: 1 }
      if (sql.startsWith('INSERT INTO core_auth_memory_objects')) {
        pending.set(args[1], { installation_id: args[0], id: args[1], workspace_id: args[2], namespace: args[3], author_agent_id: args[4], kind: args[5], content: args[6], content_hash: args[7], ownership_hash: args[8], origin_session_id: args[9], version: 1 })
        return { rows: [], rowCount: 1 }
      }
      if (sql.startsWith('INSERT INTO core_auth_memory_versions')) { pendingVersions.push(args); return { rows: [], rowCount: 1 } }
      if (sql.startsWith('INSERT INTO core_auth_audit')) return { rows: [], rowCount: 1 }
      if (sql.startsWith('SELECT * FROM core_auth_memory_objects')) {
        assert.match(sql, /WHERE installation_id = \$1 AND workspace_id = \$2 AND namespace = \$3/)
        const filtered = [...pending.values()].filter(row => row.installation_id === args[0] && row.workspace_id === args[1] && row.namespace === args[2])
        const result = sql.includes('AND id = $4') ? filtered.filter(row => row.id === args[3]) : filtered.filter(row => (!args[3] || row.kind === args[3]) && (!args[6] || row.origin_session_id === args[6]) && row.content.includes(String(args[4]).replaceAll('%', ''))).slice(0, args[5])
        return { rows: result, rowCount: result.length }
      }
      if (sql.startsWith('UPDATE core_auth_memory_objects')) {
        const row = pending.get(args[3])
        if (!row || row.installation_id !== args[0] || row.workspace_id !== args[1] || row.namespace !== args[2] || row.version !== args[7]) return { rows: [], rowCount: 0 }
        Object.assign(row, { content: args[4], content_hash: args[5], ownership_hash: args[6], version: row.version + 1 })
        return { rows: [{ id: row.id }], rowCount: 1 }
      }
      throw new Error('unexpected injected owned-memory query')
    }, release: () => undefined }
  } }
  const store = new PostgresCredentialStore(pool as any, principal.actor.installationId)
  const memory = new OwnedCoreMemoryStore()
  return { store, memory, rows: () => rows, versions: () => versions }
}

test('authenticated owned capture can be read and searched through a content-bound canonical reference', async () => {
  const f = fixture()
  const captured = await f.store.transaction(tx => f.memory.capture(tx, principal, { content: 'Owned fixture note; api_key=synthetic-example-value' }), 'request')
  assert.equal(captured.workspaceId, 'workspace-a')
  assert.equal(captured.namespace, 'work')
  assert.equal(captured.authorAgentId, 'actor-a')
  assert.ok(captured.reference.includes(captured.contentHash))
  assert.ok(!captured.content.includes('synthetic-example-value'))
  const read = await f.store.transaction(tx => f.memory.get(tx, principal, captured.reference), 'request')
  assert.equal(read.contentHash, captured.contentHash)
  const found = await f.store.transaction(tx => f.memory.search(tx, principal, { query: 'Owned fixture' }), 'request')
  assert.deepEqual(found.map(row => row.id), [captured.id])
})

test('workspace/namespace ownership cannot be inferred from raw files, project paths or a public object ID', async () => {
  const f = fixture()
  const captured = await f.store.transaction(tx => f.memory.capture(tx, principal, { content: 'workspace-a private fixture' }), 'request')
  for (const actor of [{ ...principal.actor, workspaceId: 'workspace-b' }, { ...principal.actor, namespace: 'other' }]) {
    const caller = { ...principal, actor }
    await assert.rejects(f.store.transaction(tx => f.memory.get(tx, caller, captured.reference), 'request'), /scope_denied/)
    assert.deepEqual(await f.store.transaction(tx => f.memory.search(tx, caller), 'request'), [])
  }
  for (const path of ['/shared/MEMORY.md', 'memory/global.md', 'file:///workspace-a/shared.md']) await assert.rejects(f.store.transaction(tx => f.memory.get(tx, principal, path), 'request'), /scope_denied/)
})

test('content or canonical ownership changes invalidate the proof before private output', async () => {
  const f = fixture()
  const captured = await f.store.transaction(tx => f.memory.capture(tx, principal, { content: 'original owned fixture' }), 'request')
  f.rows().get(captured.id)!.content = 'unowned mixed-document content'
  await assert.rejects(f.store.transaction(tx => f.memory.get(tx, principal, captured.reference), 'request'), /scope_denied/)
  await assert.rejects(f.store.transaction(tx => f.memory.search(tx, principal), 'request'), /scope_denied/)
})

test('new candidate ownership and immutable versions survive edits without granting review authority', async () => {
  const f = fixture()
  const candidate = await f.store.transaction(tx => f.memory.capture(tx, principal, { content: 'candidate draft', kind: 'candidate' }), 'request')
  assert.equal(candidate.state, 'draft')
  const peer = { ...principal, actor: { ...principal.actor, agentId: 'peer-reviewer' }, roles: ['reviewer'] }
  await assert.rejects(f.store.transaction(tx => f.memory.updateDraftCandidate(tx, peer, candidate.reference, 'peer edit'), 'request'), /policy_denied/)
  const updated = await f.store.transaction(tx => f.memory.updateDraftCandidate(tx, principal, candidate.reference, 'author updated draft'), 'request')
  assert.equal(updated.version, 2)
  assert.equal(updated.state, 'draft')
  assert.equal(f.versions().length, 2)
  await assert.rejects(f.store.transaction(tx => f.memory.get(tx, principal, candidate.reference), 'request'), /scope_denied/)
  assert.equal((await f.store.transaction(tx => f.memory.get(tx, principal, updated.reference), 'request')).content, 'author updated draft')
})

test('failed capture transaction leaves no object/version and cannot run as a read-only credential', async () => {
  const f = fixture()
  await assert.rejects(f.store.transaction(async tx => {
    await f.memory.capture(tx, principal, { content: 'rolled-back fixture' })
    throw new Error('synthetic rollback')
  }, 'request'), /synthetic rollback/)
  assert.equal(f.rows().size, 0)
  assert.equal(f.versions().length, 0)
  await assert.rejects(f.store.transaction(tx => f.memory.capture(tx, { ...principal, scopes: ['memory:read'] }, { content: 'denied' }), 'request'), /scope_denied/)
})

test('the named core memory tools capture, search and read owned content without falling through to legacy files', async () => {
  const f = fixture()
  const tools = new OwnedCoreTools()
  const receipt = await f.store.transaction(tx => tools.execute(tx, principal, 'memory_post_status', { status: 'named tool fixture', agent: 'codex', workspaceId: principal.actor.workspaceId }), 'request') as { path: string }
  const results = await f.store.transaction(tx => tools.execute(tx, principal, 'search_memory', { query: 'named tool', workspaceId: principal.actor.workspaceId, namespace: principal.actor.namespace }), 'request') as { results: { path: string }[] }
  assert.equal(results.results[0].path, receipt.path)
  const content = await f.store.transaction(tx => tools.execute(tx, principal, 'memory_get', { path: receipt.path }), 'request') as { content: string }
  assert.equal(content.content, 'named tool fixture')
  await assert.rejects(f.store.transaction(tx => tools.execute(tx, principal, 'memory_get', { path: 'MEMORY.md' }), 'request'), /scope_denied/)
  await assert.rejects(f.store.transaction(tx => tools.execute(tx, principal, 'search_memory', { query: 'named tool', projectPath: '/unowned' }), 'request'), /scope_denied/)
  await assert.rejects(f.store.transaction(tx => tools.execute(tx, principal, 'save_memory', { content: 'no global fallback' }), 'request'), /scope_denied/)
})
