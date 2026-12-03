import test from 'node:test'
import assert from 'node:assert/strict'
import type pg from 'pg'
import { decodeCoreBriefContext, readCoreBriefContext, CORE_BRIEF_CONTEXT_SQL, CORE_BRIEF_CONTEXT_COLUMNS } from '../src/core/credentials/brief-context.js'
import { withCoreExecution } from '../src/core/credentials/execution-context.js'
import { PostgresCredentialTransaction } from '../src/core/credentials/postgres-store.js'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'
import { resolveWorkspaceHold } from '../src/core/operator-holds.js'
import { readWorkspaceFamilyPause, getAgentDispatchDiagnostics } from '../src/core/scheduler-assignment.js'
import { readProviderCapacitySuppression } from '../src/core/provider-capacity.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'
import type { WorkspaceRecord } from '../src/core/workspaces.js'
import type { RuntimeSessionRecord } from '../src/core/terminal-binding-types.js'

function fixture() {
  const p: CorePrincipal = { credentialId: 'credential', credentialExpiresAt: Date.now() + 60_000, transportId: 'transport', bindingGeneration: 1,
    actor: { installationId: 'installation', workspaceId: 'workspace', namespace: 'work', agentId: 'own', runtimeSessionId: 'session', family: 'codex', generation: 1, mode: 'core-credential' },
    roles: ['dev'], roleCeiling: ['dev'], scopes: ['work:read'] }
  const pages: Record<string, unknown>[][] = [
    [{ installationId: 'installation', installationGeneration: '1', format: 1, minimumReader: 1 }],
    [{ workspaceId: 'workspace', namespace: 'work', title: 'Workspace', status: 'active', metadataValid: true, scopeValid: true, policyRootsValid: true, policyMetadata: {} }],
    [{ sessionId: 'session', agentId: 'own', workspaceId: 'workspace', status: 'active' }],
    [{ globalPolicy: {}, metadataValid: true }], [] ]
  const tagged = (kind: string, fields: Record<string, unknown>) => Object.fromEntries(CORE_BRIEF_CONTEXT_COLUMNS[4].map(key => [key, key === 'kind' ? kind : key === 'workspaceId' ? 'workspace' : fields[key] ?? null]))
  const member = (id = 'group', archivedAt: string | null = null) => tagged('membership', { groupId: id, joinedGroupId: id, archivedAt })
  const hold = (fields: Record<string, unknown> = {}) => tagged('hold', { id: 'hold', scope: 'runtime', scopeId: null, familiesJson: null, state: 'paused', reason: 'Operator hold', actor: 'operator', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...fields })
  const decode = () => decodeCoreBriefContext(pages, p, 1)
  return { p, pages, tagged, member, hold, decode }
}

test('C01 genuine narrow no-hold context with canonical defaults, no invented full records', () => {
  const f = fixture(), c = f.decode()
  assert.equal(c.workspace.id, 'workspace'); assert.equal(c.ownSession.status, 'active')
  assert.equal(c.effectiveFamilyPolicy.codex.effective, true)
  assert.deepEqual(c.workspace.operatorHolds, [])
  for (const key of ['paths', 'primaryPath', 'leadState', 'createdAt']) assert.equal(Object.hasOwn(c.workspace, key), false)
  for (const key of ['hostId', 'pid', 'metadata', 'projectPath', 'startedAt']) assert.equal(Object.hasOwn(c.ownSession, key), false)
})

test('C02 required missing/duplicate/foreign/inactive context and installation fences refuse', () => {
  for (const index of [0, 1, 2, 3]) {
    const f = fixture(); f.pages[index] = []; assert.throws(f.decode, /policy_denied/)
    const duplicate = fixture(); duplicate.pages[index].push({ ...duplicate.pages[index][0] }); assert.throws(duplicate.decode, /policy_denied/)
  }
  for (const [index, key, value] of [[0, 'installationId', 'foreign'], [0, 'installationGeneration', '2'], [0, 'minimumReader', 2], [1, 'namespace', 'global'], [2, 'sessionId', 'foreign'], [2, 'agentId', 'foreign'], [2, 'status', 'detached']] as const) {
    const f = fixture(); f.pages[index][0][key] = value; assert.throws(f.decode, /policy_denied/)
  }
})

test('C03 strict projected metadata/known policy fields and validity flags refuse corruption', () => {
  for (const patch of [{ metadataValid: false }, { scopeValid: false }, { policyRootsValid: false }, { policyMetadata: { familyPauses: 'bad' } },
    { policyMetadata: { agentFamilyPolicy: { codex: { mode: 'operator_override' } } } }, { policyMetadata: { privatePaths: '/secret' } }]) {
    const f = fixture(); Object.assign(f.pages[1][0], patch); assert.throws(f.decode, /policy_denied/)
  }
  const extra = fixture(); extra.pages[2][0].nativeMetadata = {}; assert.throws(extra.decode, /policy_denied/)
})

test('C04 effective family ceiling, inherited policy and informational family-pause until are canonical', () => {
  const f = fixture(); f.pages[3][0].globalPolicy = { codex: { enabled: false } }
  f.pages[1][0].policyMetadata = { agentFamilyPolicy: { codex: { mode: 'enabled' } }, familyPauses: { codex: { paused: true, until: '2000-01-01T00:00:00Z' } } }
  const c = f.decode(); assert.equal(c.effectiveFamilyPolicy.codex.effective, false); assert.equal(c.effectiveFamilyPolicy.codex.source, 'global')
  assert.equal(readWorkspaceFamilyPause(c.workspace, 'codex')?.paused, true)
})

test('C05 canonical runtime/workspace/group/expiry/family/draining hold semantics', () => {
  const f = fixture()
  f.pages[4] = [f.hold({ scope: 'group', scopeId: 'group', state: 'draining', familiesJson: '[]' }), f.member()]
  let c = f.decode(); assert.equal(resolveWorkspaceHold(c.workspace, 'codex')?.allowsOwnedContinuation, true)
  f.pages[4] = [f.hold({ scope: 'workspace', scopeId: 'workspace', familiesJson: '["claude"]' })]
  c = f.decode(); assert.equal(resolveWorkspaceHold(c.workspace, 'codex'), null)
  f.pages[4] = [f.hold({ expiresAt: '2000-01-01T00:00:00Z' })]
  c = f.decode(); assert.equal(resolveWorkspaceHold(c.workspace, 'codex'), null)
  f.pages[4] = [f.hold()]; c = f.decode(); assert.equal(resolveWorkspaceHold(c.workspace, 'codex')?.state, 'paused')
})

test('C06 atomic current membership validates archive/dangling joins and whole foreign-group refusal', () => {
  const f = fixture(); f.pages[4] = [f.member('group', '2000-01-01T00:00:00Z')]
  assert.deepEqual(f.decode().workspace.operatorHolds, [])
  f.pages[4].push(f.hold({ scope: 'group', scopeId: 'group' })); assert.throws(f.decode, /policy_denied/)
  const dangling = fixture(); const row = dangling.member(); row.joinedGroupId = null; dangling.pages[4] = [row]; assert.throws(dangling.decode, /policy_denied/)
})

test('C07 bound before filtering: 256 total rows may pass, sentinel/aggregate bytes refuse', () => {
  const f = fixture(); f.pages[4] = Array.from({ length: 256 }, (_, i) => f.member(String(i)))
  assert.equal(f.decode().workspace.id, 'workspace')
  f.pages[4].push(f.member('overflow')); assert.throws(f.decode, /policy_denied/)
  const huge = fixture(); huge.pages[1][0].title = 'x'.repeat(128 * 1024); assert.throws(huge.decode, /policy_denied/)
  const mixed = fixture(); mixed.pages[4] = [...Array.from({ length: 129 }, (_, i) => mixed.member(String(i))), ...Array.from({ length: 128 }, (_, i) => mixed.hold({ id: `hold${i}`, expiresAt: '2000-01-01T00:00:00Z' }))]
  assert.throws(mixed.decode, /policy_denied/)
})

test('C08 source query contract uses one membership/hold statement and bounded sentinels', () => {
  assert.equal(CORE_BRIEF_CONTEXT_SQL.length, 5)
  const sql = CORE_BRIEF_CONTEXT_SQL[4]
  assert.match(sql, /current_members AS MATERIALIZED/); assert.match(sql, /relevant_holds AS MATERIALIZED/)
  assert.match(sql, /UNION ALL/); assert.match(sql, /LIMIT 257/)
  assert.equal(CORE_BRIEF_CONTEXT_SQL.some(sql => /workspace_paths|session.*metadata_json|INSERT|DELETE|UPDATE/.test(sql)), false)
})

test('C09 strict tagged holds reject malformed scope/JSON/timestamps/foreign/duplicate data', () => {
  for (const fields of [{ scope: 'foreign' }, { scope: 'workspace', scopeId: 'foreign' }, { familiesJson: '[1]' }, { familiesJson: '{' }, { createdAt: 'yesterdayish' }, { state: 'active' }, { endedAt: '2020-01-01' }]) {
    const f = fixture(); f.pages[4] = [f.hold(fields)]; assert.throws(f.decode, /policy_denied/)
  }
  const duplicate = fixture(); duplicate.pages[4] = [duplicate.hold(), duplicate.hold()]; assert.throws(duplicate.decode, /policy_denied/)
})

test('C10 provider canonical source/retry semantics and malformed actionable identity', () => {
  const f = fixture()
  const capacity = { active: true, provider: 'claude', kind: 'organization_spend_limit', scope: 'family', family: 'codex', reason: 'capacity', sourceClass: 'provider_error_line', detectedAt: new Date().toISOString(), fingerprint: 'known', nextRetryAt: '2000-01-01T00:00:00Z' }
  f.pages[1][0].policyMetadata = { capacitySuppressions: { 'family:codex': capacity } }
  let c = f.decode(); assert.equal(readProviderCapacitySuppression({ id: 'own', family: 'codex' }, c.workspace), null)
  capacity.nextRetryAt = '2999-01-01T00:00:00Z'; c = f.decode(); assert.equal(readProviderCapacitySuppression({ id: 'own', family: 'codex' }, c.workspace)?.reason, 'capacity')
  capacity.family = 'foreign'; assert.throws(f.decode, /policy_denied/)
})

test('C11 narrow/full classifier inputs have equal policy results without fabricated production fields', () => {
  const f = fixture(), c = f.decode()
  const me: AgentInstanceRecord = { id: 'own', agentInstanceId: 'own', workspaceId: 'workspace', family: 'codex', displayName: 'Alpha', logicalName: 'alpha', operatorLabel: 'alpha', roles: ['dev'], status: 'active', isLive: true, isLead: false, registeredAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString(), metadata: { nonTerminal: true, terminalMode: 'none' } }
  const legacyWorkspace: WorkspaceRecord = { ...c.workspace, paths: [], leadState: 'missing', createdAt: '', updatedAt: '' }
  const legacySession: RuntimeSessionRecord = { ...c.ownSession, hostId: 'fixture-host', startedAt: '', lastHeartbeatAt: '', updatedAt: '' }
  assert.deepEqual(getAgentDispatchDiagnostics(me, undefined, c.workspace, [], [], [me], undefined, 600_000, [], c.ownSession, [], c.effectiveFamilyPolicy),
    getAgentDispatchDiagnostics(me, undefined, legacyWorkspace, [], [], [me], undefined, 600_000, [], legacySession, [], c.effectiveFamilyPolicy))
})

test('C12 fake current PG envelope exercises closure, query poisoning and fence refusal; not real SQL proof', async () => {
  for (const mode of ['pass', 'query_failure', 'bad_timeout', 'fence'] as const) {
    const f = fixture(); const calls: string[] = []
    const client = { query: async (sql: string) => {
      calls.push(sql)
      if (sql.includes('set_config')) return { rows: [{ configured_ms: mode === 'bad_timeout' ? '4000' : '1000' }] }
      if (mode === 'query_failure') throw new Error('fixture query failure')
      const index = CORE_BRIEF_CONTEXT_SQL.findIndex(query => sql.includes(query))
      assert.notEqual(index, -1)
      const payload = f.pages[index]
      return { rows: [{ row_count: String(payload.length), byte_count: String(Buffer.byteLength(JSON.stringify(payload))), payload }] }
    } } as unknown as pg.PoolClient
    const pool = {} as pg.Pool
    const operation = () => withPostgresTransactionClient(pool, client, async () => {
      const tx = new PostgresCredentialTransaction('installation', 'request', 1, () => { if (mode === 'fence') throw new Error('fixture fence') })
      return withCoreExecution(f.p, () => readCoreBriefContext(tx, f.p))
    })
    if (mode === 'pass') assert.equal((await operation()).result.workspace.id, 'workspace')
    else await assert.rejects(operation(), /fixture query failure|policy_denied|fixture fence/)
    assert.ok(calls.every(sql => !/\b(INSERT|UPDATE|DELETE|COMMIT|BEGIN)\b/.test(sql)))
  }
})
