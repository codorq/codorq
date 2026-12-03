import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type pg from 'pg'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CoreCredentialAuthority, credentialDigest } from '../src/core/credentials/authority.js'
import { PostgresCredentialStore, PostgresCredentialTransaction } from '../src/core/credentials/postgres-store.js'
import { readCurrentCoreActorPolicy } from '../src/core/credentials/postgres-policy.js'
import { resolveCorePostgresTarget } from '../src/core/credentials/postgres-targets.js'
import { currentCorePrincipal } from '../src/core/credentials/execution-context.js'
import { assertCoreBriefInput } from '../src/core/credentials/brief-input.js'
import { CORE_BRIEF_CONTEXT_SQL } from '../src/core/credentials/brief-context.js'
import { CORE_CREDENTIAL_ACTIVATION_READY } from '../src/core/credentials/activation.js'
import type { CoreActor, CoreCredential, CorePrincipal, CoreScope } from '../src/core/credentials/types.js'
import type { CoreBriefReadPorts } from '../src/core/credentials/brief-consumer.js'
import type { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { createCoreMcpRequestGuard } from '../src/mcp/core-dispatch.js'
import { createConfiguredMcpServer } from '../src/mcp/server.js'

// SOURCE / UNRUN. Real SDK + authority + PostgresCredentialStore/transaction +
// production policy, resolver, service graph and brief reader factory. Only the
// underlying pg protocol is scripted; no real Pool, DB, listener or native probe.
const actor: CoreActor = { installationId: 'installation', workspaceId: 'workspace', namespace: 'work', agentId: 'own', runtimeSessionId: 'session', family: 'codex', generation: 1, mode: 'core-credential' }
function fixture(scopes: CoreScope[] = ['work:read']) {
  const secret = 's'.repeat(43), stamp = new Date().toISOString()
  const credential: CoreCredential = { id: 'credential', tokenHash: credentialDigest(secret), installationGeneration: 1, actor,
    state: 'active', scopes, roleCeiling: ['dev'], issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
    revokedAt: null, enrollmentId: 'enrollment', predecessorId: null, issuerPermissions: { createActor: false, takeover: false }, transportId: 'transport', bindingGeneration: 1 }
  const state = { sql: [] as string[], connects: 0, releases: 0, commits: 0, rollbacks: 0, bound: 0, targetReads: 0,
    clock: Date.now(), hostGeneration: 1, mode: '', workspaceStatus: 'active', principals: [] as CorePrincipal[], reads: [] as CoreBriefReadPorts[],
    checkpoints: [] as Record<string, unknown>[], audits: 0 }
  const envelope = (payload: unknown[]) => ({ rows: [{ row_count: String(payload.length), byte_count: String(Buffer.byteLength(JSON.stringify(payload))), payload }] })
  const metadata = () => ({ workspaceId: actor.workspaceId, namespace: actor.namespace, requiredRoles: ['dev'] })
  const task = (id: string, status: string, assigned = false) => ({ id, listId: 'work::workspace-workspace', title: id, description: null, status,
    priority: 1, complexity: 3, ownerAgent: null, tags: '', createdAt: stamp, updatedAt: stamp,
    metadataJson: JSON.stringify({ ...metadata(), ...(assigned ? { assignedAgentId: 'own' } : {}) }), lastMcpSessionId: null, releaseId: null, releaseExecution: null, scopeValid: true })
  const pages = () => [
    [{ installationId: 'installation', installationGeneration: '1', format: 1, minimumReader: 1 }],
    [{ workspaceId: 'workspace', namespace: 'work', title: 'Workspace', status: state.workspaceStatus, metadataValid: true, scopeValid: state.mode !== 'context-foreign', policyRootsValid: true, policyMetadata: {} }],
    [{ sessionId: 'session', agentId: 'own', workspaceId: 'workspace', status: 'active' }],
    [{ globalPolicy: {}, metadataValid: true }], []
  ]
  const client = { release: () => { state.releases++ }, query: async (sql: string, args: unknown[] = []) => {
    state.sql.push(sql)
    if (sql === 'BEGIN ISOLATION LEVEL READ COMMITTED') return { rows: [] }
    if (sql === 'COMMIT') { if (state.mode === 'commit-failure') throw new Error('synthetic commit failure'); state.commits++; return { rows: [] } }
    if (sql === 'ROLLBACK') { state.rollbacks++; return { rows: [] } }
    if (sql.includes('set_config')) return { rows: [{ configured_ms: '1000' }] }
    if (sql.includes('pg_advisory_xact_lock_shared')) return { rows: [] }
    if (sql.startsWith('SELECT format, minimum_reader')) return { rows: [{ format: 1, minimum_reader: 1, restore_generation: 1 }], rowCount: 1 }
    if (sql.includes('core_registry_rows')) {
      if (sql.includes('FROM core_auth_credentials')) return envelope(args[1] === credential.tokenHash ? [{ record: credential }] : [])
      if (sql.includes('FROM core_auth_actors')) return envelope([{ record: actor }])
      throw new Error('unexpected registry table')
    }
    if (sql.includes('core_policy_rows')) {
      if (sql.includes('FROM workspaces')) return envelope([{ id: 'workspace', namespace: 'work', status: state.workspaceStatus, metadata_json: '{}', metadata_valid: true }])
      if (sql.includes('FROM schema_meta')) return envelope([{ value: JSON.stringify(state.mode === 'family-disabled' ? { codex: { enabled: false } } : {}), metadata_valid: true }])
      if (sql.includes('FROM agent_instances')) return envelope([{ id: 'own', workspace_id: 'workspace', family: 'codex', role_json: '["dev","reviewer","lead"]', session_id: 'session', status: 'active', metadata_json: JSON.stringify({ paused: state.mode === 'agent-paused' }), metadata_valid: true, unexpired: true }])
      if (sql.includes('FROM sessions')) return envelope([{ id: 'session', workspace_id: 'workspace', agent_id: 'own', status: 'active' }])
      throw new Error('unexpected policy SQL')
    }
    if (sql.includes('metadata_scope_valid')) return { rows: [{ workspace_id: 'workspace', namespace: 'work', metadata_scope_valid: true }] }
    if (sql.includes('core_graph_list')) return envelope([{ id: 'work::workspace-workspace', title: 'Tasks', agent: 'codex', projectPath: null, tags: '', createdAt: stamp, updatedAt: stamp, metadataJson: '{}' }])
    if (sql.includes('core_graph_tasks')) {
      if (state.mode === 'overflow') return { rows: [{ row_count: '257', byte_count: '100', payload: null }] }
      return envelope([task('assigned', 'in_progress', true), task('assigned-ready', 'ready', true), task('ready', 'ready')].map(row => ({ ...row, scopeValid: state.mode !== 'graph-foreign' })))
    }
    if (sql.includes('core_graph_dependencies') || sql.includes('core_graph_releases')) return envelope([])
    if (sql.includes('core_agent_roster')) {
      const payload = [{ id: 'own', workspaceId: 'workspace', namespace: 'work', family: 'codex', displayName: 'Fixture', roleJson: '["dev","reviewer","lead"]', sessionId: 'session', isLead: 1, leadState: 'locked', status: 'active', model: 'fixture', registeredAt: stamp, expiresAt: null, exitReason: null,
        metadataJson: JSON.stringify({ quotaBlocked: state.mode === 'quota', ...(state.mode === 'adapter' ? { adapterTransportStatus: 'failed' } : {}) }), agentUpdatedAt: stamp,
        sessionPid: null, sessionUpdatedAt: stamp, hasLiveTerminalBinding: 0, scopeValid: true, sessionEvidence: 'owned', sessionOwner: 'own', sessionWorkspace: 'workspace', sessionStatus: 'active', observation: null }]
      const bytes = Buffer.byteLength(JSON.stringify(payload))
      return { rows: [{ row_count: '1', decoded_bytes: String(bytes), escaped_bytes: String(6 * bytes), payload }] }
    }
    if (sql.includes('FROM agent_capabilities')) return envelope([{ family: 'codex', model: 'fixture', capabilityTier: 5, status: 'active' }])
    for (let i = 0; i < CORE_BRIEF_CONTEXT_SQL.length; i++) if (sql.includes(CORE_BRIEF_CONTEXT_SQL[i])) {
      if (i === 4 && state.mode === 'expire-during-read') state.clock = credential.expiresAt + 1
      if (i === 4 && state.mode === 'host-fence') state.hostGeneration = 2
      return envelope(pages()[i])
    }
    if (sql.includes('FROM review_findings')) return envelope([])
    if (sql.includes('FROM qa_results')) return sql.includes('LEAST(count(*), 100)') ? envelope([{ totalCount: '0' }]) : envelope([])
    if (sql.includes('FROM core_auth_channel_messages') || sql.includes('FROM core_auth_memory_objects')) return { rows: [] }
    // Owned continuation: one current row per actor, keyed only by the principal.
    if (sql.startsWith('INSERT INTO core_auth_checkpoints')) {
      const at = new Date()
      state.checkpoints = [{ installationId: args[0], workspaceId: args[1], namespace: args[2], agentId: args[3], recordId: args[4], originSessionId: args[5],
        checkpointTrigger: args[8], payload: JSON.parse(String(args[9])), contentHash: args[10], ownershipHash: args[11], updatedAt: at.toISOString() }]
      return { rows: [{ record_id: args[4], updated_at: at }], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO core_auth_audit')) { state.audits++; return { rows: [], rowCount: 1 } }
    if (sql.includes('FROM core_auth_checkpoints')) return envelope(state.checkpoints)
    throw new Error('unexpected scripted SQL')
  } }
  const pool = { connect: async () => { state.connects++; return client }, query: async () => { throw new Error('raw pool query forbidden') } }
  const store = new PostgresCredentialStore(pool as unknown as pg.Pool, 'installation', 1, () => state.hostGeneration)
  const authority = new CoreCredentialAuthority(store, 'installation', () => state.clock)
  // Skeletal MemDb only supplies adapter shape to the actual service; no brief,
  // graph, reader port or CredentialTransaction implementation is substituted.
  const service = new MemoryService({ getAdapter: () => ({ engine: 'postgres', requirePostgres: () => pool }) } as unknown as MemoryDb, {
    redactSensitive: false, namespace: 'work', agentHeartbeatTtlMs: 60_000, capabilityDownwardFenceDelta: 0,
    semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, vectorWeight: 0.7, ftsWeight: 0.3, commandTimeoutMs: 8000, httpTimeoutMs: 8000 },
    policy: 'default', sensitivity: 'private', agentWorktree: { enabled: false }
  })
  const guard = createCoreMcpRequestGuard(authority, {
    policy: readCurrentCoreActorPolicy,
    resolveTarget: (tx, kind, id) => { state.targetReads++; return resolveCorePostgresTarget(tx, kind, id) },
    taskWriter: () => { throw new Error('writer not admitted by this read fixture') },
    briefReadPorts: (tx, principal) => {
      assert.ok(tx instanceof PostgresCredentialTransaction)
      assert.equal(currentCorePrincipal(), principal)
      state.bound++; state.principals.push(principal)
      const reads = service.bindCoreBriefReadPorts(tx, principal)
      assert.equal(reads.heartbeatTtlMs, 60_000)
      assert.equal(reads.queuePolicy.getOptions().capabilityDownwardFenceDelta, 0)
      assert.equal(reads.principal, principal)
      state.reads.push(reads)
      // Negative fault injection only; positive cases always use the real ports.
      if (state.mode === 'cloned-principal') return { ...reads, principal: { ...principal } }
      if (state.mode === 'oversize-output') return { ...reads, readContext: async () => {
        const context = await reads.readContext()
        return { ...context, workspace: { ...context.workspace, title: 'x'.repeat(1024 * 1024) } }
      } }
      return reads
    }
  }, () => ({ secret, lease: { transportId: 'transport', bindingGeneration: 1 } }))
  const direct = (name: string, args: unknown = {}) => guard.tool({ method: 'tools/call', params: { name, arguments: args } } as Parameters<typeof guard.tool>[0], async () => { throw new Error('legacy invoke forbidden') })
  return { state, credential, guard, service, direct }
}

function payload(result: unknown) {
  assert.ok(result !== null && typeof result === 'object' && 'content' in result)
  const content = result.content
  assert.ok(Array.isArray(content) && content.length > 0)
  const first: unknown = content[0]
  assert.ok(first !== null && typeof first === 'object' && 'type' in first && first.type === 'text' && 'text' in first)
  assert.ok(typeof first.text === 'string')
  return JSON.parse(first.text)
}
async function sdk(f: ReturnType<typeof fixture>, run: (client: Client) => Promise<void>, profile: 'core' | 'legacy-full' = 'core') {
  const dir = mkdtempSync(join(tmpdir(), 'sdk-brief-join-'))
  const old = { dir: process.env.CODORQ_DIR, logging: process.env.CODORQ_LOGGING_ENABLED }
  process.env.CODORQ_DIR = dir; process.env.CODORQ_LOGGING_ENABLED = 'false'
  const server = createConfiguredMcpServer(f.service, { dataDir: dir, memoryDir: join(dir, 'memory'), longTermMemoryPath: join(dir, 'MEMORY.md') }, 'work', () => 'transport', () => new Set(['transport']), { toolProfile: profile, ...(profile === 'core' ? { coreGuard: f.guard } : {}) })
  const client = new Client({ name: 'actual-brief-join-fixture', version: '1' })
  const [ct, st] = InMemoryTransport.createLinkedPair()
  try { await server.connect(st); await client.connect(ct); await run(client) }
  finally {
    await client.close(); await server.close()
    if (old.dir === undefined) delete process.env.CODORQ_DIR; else process.env.CODORQ_DIR = old.dir
    if (old.logging === undefined) delete process.env.CODORQ_LOGGING_ENABLED; else process.env.CODORQ_LOGGING_ENABLED = old.logging
    // Evidence retained, no resource-owner cleanup is authorized here.
  }
}

test('J01 real SDK reaches real guarded production brief factory with work:read only', async () => {
  assert.throws(() => payload({ toolResult: { synthetic: true } }))
  assert.throws(() => payload({ content: [{ type: 'text', text: 42 }] }))
  const f = fixture()
  await sdk(f, async client => {
    for (const name of ['workspace_my_work', 'workspace_brief_get', 'agent_brief_get']) {
      const before = f.state.commits
      const result = await client.callTool({ name, arguments: {} })
      assert.notEqual(result.isError, true)
      const value = payload(result)
      assert.equal(value.profile, 'core-brief-v1'); assert.equal(value.ownAgentId, 'own')
      assert.deepEqual(value.roles, ['dev']); assert.deepEqual(value.readyForMyRoles.dev.map((row: { id: string }) => row.id), ['ready'])
      assert.deepEqual(value.assignedToMe.map((row: { id: string }) => row.id).sort(), ['assigned', 'assigned-ready'])
      assert.equal(value.coverage.channels.state, 'scope_denied'); assert.equal(value.coverage.memory.state, 'scope_denied')
      assert.equal(f.state.commits, before + 1)
    }
  })
  assert.equal(f.state.bound, 3)
  assert.equal(new Set(f.state.principals).size, 3, 'fresh authenticated principal on each call')
  assert.ok(f.state.sql.some(sql => sql.includes('core_graph_tasks')))
  assert.equal(f.state.sql.some(sql => /^(INSERT|UPDATE|DELETE|SAVEPOINT)/.test(sql)), false)
  assert.equal(f.state.connects, f.state.releases)
})

test('J02 strict raw SDK fields survive to refusal before factory and target lookup', async () => {
  const f = fixture()
  await sdk(f, async client => {
    for (const args of [{ acknowledgeCursor: 'old' }, { cursor: 'old' }, { unknownSelector: 'own' }, { identityProof: 'fake' }, { agentId: 'foreign' }]) {
      const before = f.state.bound, targets = f.state.targetReads
      const result = await client.callTool({ name: 'workspace_my_work', arguments: args })
      assert.equal(result.isError, true); assert.equal(f.state.bound, before); assert.equal(f.state.targetReads, targets)
    }
    const result = await client.callTool({ name: 'workspace_my_work', arguments: { cursor: 'full' } })
    assert.notEqual(result.isError, true)
  })
  assert.equal((await f.direct('agent_brief_get', { agentId: 'foreign' })).isError, true)
  assert.equal(f.state.targetReads, 0)
})

test('J03 direct present null/undefined/non-record and own undefined/symbol keys never normalize into success', async () => {
  const f = fixture()
  for (const value of [null, false, [], 'x', 1]) assert.equal((await f.direct('workspace_my_work', value)).isError, true)
  const result = await f.guard.tool({ method: 'tools/call', params: { name: 'workspace_my_work', arguments: undefined } }, async () => { throw new Error('no legacy') })
  assert.equal(result.isError, true)
  for (const value of [{ acknowledgeCursor: undefined }, { cursor: undefined }, { agentId: undefined }, { detail: { toString: () => 'full' } }, { [Symbol('unknown')]: true }]) assert.equal((await f.direct('workspace_my_work', value)).isError, true)
  assert.equal(f.state.bound, 0); assert.equal(f.state.targetReads, 0)
  const absent = await f.guard.tool({ method: 'tools/call', params: { name: 'workspace_my_work' } }, async () => { throw new Error('no legacy') })
  assert.notEqual(absent.isError, true)
})

test('J04 current authority denies revoked/expired/pause/family and detached request cannot reuse bound reads', async () => {
  for (const mode of ['revoked', 'expired', 'lease', 'scope', 'agent-paused', 'family-disabled']) {
    const f = fixture(); f.state.mode = mode
    if (mode === 'revoked') f.credential.revokedAt = Date.now()
    if (mode === 'expired') f.state.clock = f.credential.expiresAt + 1
    if (mode === 'lease') f.credential.transportId = 'different-transport'
    if (mode === 'scope') f.credential.scopes = ['task:write']
    assert.equal((await f.direct('workspace_my_work')).isError, true); assert.equal(f.state.bound, 0)
  }
  const f = fixture(); assert.notEqual((await f.direct('workspace_my_work')).isError, true)
  await assert.rejects(f.state.reads[0].readBoundedGraph(), /authentication_required/)
})

test('J05 draining/quota/adapter exclusions retain ownership and hide not-started assignments', async () => {
  for (const mode of ['draining', 'quota', 'adapter']) {
    const f = fixture(); f.state.mode = mode
    if (mode === 'draining') f.state.workspaceStatus = 'draining'
    const result = await f.direct('workspace_my_work'); assert.notEqual(result.isError, true)
    const value = payload(result)
    assert.equal(value.dispatchability.excluded, true)
    assert.deepEqual(value.readyForMyRoles, {}); assert.deepEqual(value.assignedToMe.map((row: { id: string }) => row.id), ['assigned'])
    assert.equal(value.excludedAssigned[0].id, 'assigned-ready'); assert.equal(value.excludedAssigned[0].readOnly, true)
  }
})

test('J06 SQL overflow/foreign context/commit failure/expiry/fence and output failures never deliver success', async () => {
  for (const mode of ['overflow', 'graph-foreign', 'context-foreign', 'commit-failure', 'expire-during-read', 'host-fence', 'cloned-principal', 'oversize-output']) {
    const f = fixture(); f.state.mode = mode
    const result = await f.direct('workspace_my_work')
    assert.equal(result.isError, true, mode); assert.equal(f.state.commits, 0, mode); assert.equal(f.state.rollbacks, 1, mode)
    assert.equal(f.state.connects, f.state.releases)
  }
})

test('J07 optional scopes expose truthful canonical-only partial coverage', async () => {
  const f = fixture(['work:read', 'channel:read', 'memory:read'])
  const result = await f.direct('workspace_my_work'); assert.notEqual(result.isError, true)
  const value = payload(result)
  assert.equal(value.coverage.channels.state, 'partial'); assert.equal(value.coverage.channels.legacyAndGlobalIncluded, false)
  assert.equal(value.coverage.memory.state, 'partial'); assert.equal(value.coverage.memory.legacyGlobalAndCuratedIncluded, false)
  assert.deepEqual(value.coverage.continuation, { state: 'absent', source: 'core-owned-checkpoint', legacyIncluded: false })
  assert.ok(f.state.sql.some(sql => sql.includes('FROM core_auth_channel_messages')))
  assert.ok(f.state.sql.some(sql => sql.includes('FROM core_auth_memory_objects')))
  const denied = fixture(); await denied.direct('workspace_my_work')
  assert.equal(denied.state.sql.some(sql => /FROM core_auth_(channel_messages|memory_objects)/.test(sql)), false)
})

test('J08 core discovery remains unchanged: workspace brief is lead-home, explicit call-by-name is guarded', async () => {
  const f = fixture()
  await sdk(f, async client => {
    const listed = await client.listTools()
    assert.equal(listed.tools.some(row => row.name === 'workspace_brief_get'), false)
    assert.equal(listed.tools.some(row => row.name === 'workspace_my_work'), true)
    assert.notEqual((await client.callTool({ name: 'workspace_brief_get', arguments: {} })).isError, true)
    assert.equal((await client.callTool({ name: 'unknown-private-tool', arguments: {} })).isError, true)
    assert.equal((await client.callTool({ name: 'role_brief_get', arguments: {} })).isError, true)
    assert.notEqual((await client.callTool({ name: 'codorq_capabilities', arguments: {} })).isError, true)
  })
  assert.equal(CORE_CREDENTIAL_ACTIVATION_READY, false)
})

test('J09 legacy default profile still advertises workspace brief without entering the credential guard', async () => {
  const f = fixture()
  await sdk(f, async client => {
    const listed = await client.listTools()
    assert.equal(listed.tools.some(row => row.name === 'workspace_brief_get'), true)
    assert.equal(listed.tools.some(row => row.name === 'codorq_capabilities'), false)
  }, 'legacy-full')
  assert.equal(f.state.bound, 0); assert.equal(f.state.connects, 0)
})

test('J10 pure validator requires exact principal selectors and preserves all forbidden-key refusals', () => {
  const principal: CorePrincipal = { actor, scopes: ['work:read'], roles: ['dev'], roleCeiling: ['dev'], credentialId: 'pure-validator-fixture', credentialExpiresAt: Date.now() + 60_000, transportId: 'transport', bindingGeneration: 1 }
  for (const name of ['workspace_my_work', 'workspace_brief_get', 'agent_brief_get'] as const) {
    assert.doesNotThrow(() => assertCoreBriefInput(principal, name, {}))
    for (const args of [{ workspaceId: 'foreign' }, { namespace: 'global' }, { acknowledgeCursor: undefined }, { callerVerified: true }]) assert.throws(() => assertCoreBriefInput(principal, name, args), /scope_denied/)
  }
})

test('J11 real SDK capture_checkpoint writes one owned row and the next brief reports it as current continuation', async () => {
  const f = fixture(['work:read', 'continuation:write'])
  await sdk(f, async client => {
    const captured = await client.callTool({ name: 'capture_checkpoint', arguments: { trigger: 'pre_compact', activeTaskId: 'assigned', status: 'resume', nextSteps: ['finish'] } })
    assert.notEqual(captured.isError, true)
    const written = payload(captured)
    assert.equal(written.perAgentCheckpoint, 'written'); assert.equal(written.agentId, 'own'); assert.equal(Object.hasOwn(written, 'contextLifecycle'), false)
    const lifecycle = await client.callTool({ name: 'capture_checkpoint', arguments: { trigger: 'pre_compact', status: 'x',
      contextLifecycleCycleId: '00000000-0000-4000-8000-000000000000', contextLifecycleAction: 'compact' } })
    assert.equal(lifecycle.isError, true)
    const brief = payload(await client.callTool({ name: 'workspace_my_work', arguments: {} }))
    assert.equal(brief.coverage.continuation.state, 'available'); assert.equal(brief.coverage.continuation.checkpointId, written.checkpointId)
    assert.equal(brief.coverage.continuation.legacyIncluded, false); assert.deepEqual(brief.coverage.continuation.checkpoint.nextSteps, ['finish'])
  })
  assert.equal(f.state.checkpoints.length, 1); assert.equal(f.state.audits, 1)
  assert.equal(f.state.sql.some(sql => /agent_checkpoint\b|last_activity_digest|context_lifecycle/.test(sql)), false)
  const readOnly = fixture()
  await sdk(readOnly, async client => {
    assert.equal((await client.callTool({ name: 'capture_checkpoint', arguments: { trigger: 'operator', status: 'x' } })).isError, true)
  })
  assert.equal(readOnly.state.sql.some(sql => sql.startsWith('INSERT INTO core_auth_checkpoints')), false)
})
