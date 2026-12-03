import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { type CorePrincipal, type CoreActor, type CoreCredential, type CredentialStore, type CredentialTransaction, type Enrollment } from '../src/core/credentials/types.js'
import { CoreCredentialAuthority } from '../src/core/credentials/authority.js'
import { authorizeCoreTool, assertCoreTaskTransitionRole } from '../src/core/credentials/tool-policy.js'
import { coreTaskTransition, type CoreTaskWriter } from '../src/core/credentials/task-transition-port.js'
import { currentCorePrincipal, withCoreExecution, deferCoreCommitObserver } from '../src/core/credentials/execution-context.js'
import { postgresConnectionForContext, withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'
import { MemoryService } from '../src/core/service.js'
import { liveEventBus } from '../src/core/event-bus.js'
import { overlayDependencies } from '../src/core/credentials/dependency-overlay.js'
import { coreTaskAgentDependencies } from '../src/core/credentials/task-agent-dependencies.js'
import { coreTaskWakeDependencies } from '../src/core/credentials/task-wake-dependencies.js'
import { updateTaskAsync, type TasksCrudDeps } from '../src/core/tasks-crud.js'
import { taskTransitionTargetStatus } from '../src/mcp/task-transition.js'
import { CORE_CREDENTIAL_ACTIVATION_READY, assertCoreCredentialActivationReady } from '../src/core/credentials/activation.js'
import type { TaskRecord } from '../src/core/service.js'

// SOURCE ONLY / UNRUN. Resource effects: in-memory authority/writer/SQL spies;
// local source reads. MemoryService import closure requires separate admission.
// No native database, subprocess, network, real pool, timer, files written or cleanup.
const principal: CorePrincipal = {
  credentialId: 'fixture', credentialExpiresAt: 100000, transportId: 'transport', bindingGeneration: 1,
  actor: { installationId: 'i', workspaceId: 'w', namespace: 'B', agentId: 'actor', runtimeSessionId: 'session', family: 'codex', generation: 1, mode: 'core-credential' },
  scopes: ['task:write'], roles: ['dev'], roleCeiling: ['dev']
}
const source = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const region = (text: string, start: string, end: string) => {
  const a = text.indexOf(start), b = text.indexOf(end, a + start.length)
  assert.ok(a >= 0 && b > a)
  return text.slice(a, b)
}
function task(changes: Partial<TaskRecord> = {}): TaskRecord {
  return { id: 'task', listId: 'B::workspace-w', title: 'Fixture', status: 'ready', priority: 2, complexity: 1,
    createdAt: 'created', updatedAt: 'version', metadata: { workspaceId: 'w', namespace: 'B' }, ...changes }
}
function writer(row = task()) {
  const writes: unknown[] = []
  const port: CoreTaskWriter = { getTask: async () => row, updateTask: async input => {
    writes.push(input)
    return { ...row, status: input.status, updatedAt: 'next' }
  } }
  return { port, writes, row }
}
const input = { taskId: 'task', expectedVersion: 'version', action: 'claim_implementation' }
const run = <T>(fn: () => Promise<T>, p = principal) => withCoreExecution(p, fn, 'task_transition')

// The prior standalone refusal test remains in immutable writer commit 598b4e94.
// This source composition proposes guarded dispatch; activation remains separate.
test('J2-01 composed policy checks role and target; activation stays refused', async () => {
  let resolved = 0
  await authorizeCoreTool(principal, 'task_transition', input, async () => {
    resolved++
    return { workspaceId: 'w', namespace: 'B' }
  })
  assert.equal(resolved, 1)
  assertCoreTaskTransitionRole(principal, input.action)
  assert.equal(CORE_CREDENTIAL_ACTIVATION_READY, false)
  assert.throws(assertCoreCredentialActivationReady, /credential_feature_incomplete/)
})

test('J2-02 strict transition input rejects extra identity and authority without writes', async () => {
  for (const extra of [{ actorAgentId: 'foreign' }, { roles: ['lead'] }, { operatorOverride: true }, { metadata: {} }]) {
    const f = writer()
    await assert.rejects(run(() => coreTaskTransition(principal, { ...input, ...extra }, f.port)), /invalid_transition_input/)
    assert.equal(f.writes.length, 0)
  }
})

test('J2-03 principal adapter refuses foreign workspace and namespace before writer', async () => {
  for (const row of [task({ listId: 'A::workspace-w' }), task({ metadata: { workspaceId: 'foreign' } })]) {
    await assert.rejects(authorizeCoreTool(principal, 'task_update', { taskId: 'task', status: 'in_progress' }, async () => ({ workspaceId: row.metadata?.workspaceId as string, namespace: row.listId.split('::')[0] })), /scope_denied/)
    const f = writer(row)
    await assert.rejects(run(() => coreTaskTransition(principal, input, f.port)), /task_scope_mismatch/)
    assert.equal(f.writes.length, 0)
  }
})

test('J2-04 stale version refuses without writes or observers; conditional central SQL retained', async () => {
  const f = writer()
  let effects = 0
  await assert.rejects(run(async () => {
    deferCoreCommitObserver('effect', () => { effects++ })
    return coreTaskTransition(principal, { ...input, expectedVersion: 'stale' }, f.port)
  }), { code: 'TASK_UPDATE_CONFLICT' })
  assert.equal(effects, 0)
  assert.equal(f.writes.length, 0)
  const sql = region(source('src/core/tasks-crud.ts'), 'export async function updateTaskAsync(', '\nexport ')
  assert.match(sql, /assertExpectedTaskVersion\(current, parsed\)/)
  assert.match(sql, /parsed.expectedVersion !== undefined/)
  assert.match(sql, /updateResult.rowCount !== 1/)
})

test('J2-05 effective role cannot borrow wider legacy roles', async () => {
  // A valid dev-only credential cannot borrow the legacy actor's reviewer role.
  // Implementation targets instead use the central task.requiredRoles guard.
  const p = { ...principal, roles: ['dev'] }
  const reviewInput = { ...input, action: 'claim_review' }
  assert.throws(() => assertCoreTaskTransitionRole(p, reviewInput.action), /policy_denied/)
  let resolved = 0
  await assert.rejects(authorizeCoreTool(p, 'task_transition', reviewInput, async () => { resolved++
    return { workspaceId: 'w', namespace: 'B' } }), /policy_denied/)
  assert.equal(resolved, 0)
  const policy = source('src/core/credentials/tool-policy.ts')
  assert.match(policy, /principal.roles.filter/)
  assert.match(policy, /role !== 'lead'/)
})

class MemoryStore implements CredentialStore {
  actors: Record<string, CoreActor> = {}
  credentials: Record<string, CoreCredential> = {}
  enrollments: Record<string, Enrollment> = {}
  async transaction<T>(operation: (tx: CredentialTransaction) => Promise<T>): Promise<T> {
    const state = structuredClone({ actors: this.actors, credentials: this.credentials, enrollments: this.enrollments })
    const result = await operation({ installationGeneration: 1,
      assertExternalFenceCurrent: () => undefined,
      advanceInstallationGeneration: async () => { throw new Error('not part of this fixture') },
      getActor: async id => state.actors[id] ?? null, putActor: async value => { state.actors[value.agentId] = value },
      getCredential: async hash => Object.values(state.credentials).find(x => x.tokenHash === hash) ?? null,
      getCredentialById: async id => state.credentials[id] ?? null, putCredential: async value => { state.credentials[value.id] = value },
      getEnrollment: async hash => state.enrollments[hash] ?? null, putEnrollment: async value => { state.enrollments[value.tokenHash] = value },
      audit: async () => undefined
    })
    Object.assign(this, state)
    return result
  }
}
test('J2-06 pending claim recovery refuses task write before executor', async () => {
  const store = new MemoryStore(), authority = new CoreCredentialAuthority(store, 'i', () => 1000)
  const enrollment = await authority.prepareEnrollment({ actor: principal.actor, scopes: ['task:write'], roleCeiling: ['dev'], issuer: 'fixture' })
  const issued = await authority.consumeEnrollment(enrollment.secret)
  await authority.activateCredential(issued.credentialId, async () => undefined)
  const generation = await authority.bind(issued.secret, { transportId: 'transport', previousTransportId: null, expectedGeneration: 0 })
  store.actors.actor.claimRecoveryRequired = true
  let executed = 0
  await assert.rejects(authority.withRequest({ secret: issued.secret, transportId: 'transport', bindingGeneration: generation, scope: 'task:write' }, async () => ({ ...principal.actor, roles: ['dev'], active: true, familyEnabled: true, workspaceAvailable: true }), async () => { executed++ }), /policy_denied/)
  assert.equal(executed, 0)
})

// Fake pg handles are explicit test doubles, not product type escapes.
function sqlFixture() {
  const calls: string[] = []
  let connects = 0
  let row = 0, saved = 0
  const client = { query: async (sql: string) => {
    calls.push(sql)
    if (sql.startsWith('SAVEPOINT')) saved = row
    if (sql === 'UPDATE fixture') row++
    if (sql.startsWith('ROLLBACK TO')) row = saved
    return { rows: [], rowCount: 1 }
  } }
  const pool = { connect: async () => { connects++
    return client }, query: async (sql: string) => { calls.push('pool:' + sql)
    return { rows: [], rowCount: 0 } } }
  return { calls, connects: () => connects, row: () => row, client, pool }
}
test('J2-07 one credential client and savepoint rollback; no pool connect or partial row', async () => {
  const f = sqlFixture()
  // Structurally incomplete pg doubles never reach a real driver.
  await withPostgresTransactionClient(f.pool as any, f.client as any, async () => {
    const c = await postgresConnectionForContext(f.pool as any).connect()
    await c.query('BEGIN')
    await c.query('UPDATE fixture')
    await c.query('ROLLBACK')
    c.release()
  })
  assert.equal(f.connects(), 0)
  assert.equal(f.row(), 0)
  assert.deepEqual(f.calls, ['SAVEPOINT core_auth_1', 'UPDATE fixture', 'ROLLBACK TO SAVEPOINT core_auth_1', 'RELEASE SAVEPOINT core_auth_1'])
})

test('J2-08 actual service observers wait for outer commit; channel uses trusted staged intent', async () => {
  for (const failCommit of [true, false]) {
    const effects: string[] = [], statements: { sql: string, args: unknown[] }[] = []
    const service = new MemoryService({ getAdapter: () => ({ engine: 'postgres' }) } as any)
    Reflect.set(service, 'options', { ...Reflect.get(service, 'options'), eventLogger: { log: () => { effects.push('log') } } })
    Object.defineProperty(service, 'taskDetailMirrorPorts', { get: () => ({
      generatedAt: () => 'stamp', baseDir: () => '/fixture-unused',
      graphAsync: async () => ({ tasks: [] }), workflowAsync: async () => null,
      write: () => { effects.push('mirror') }, queue: () => undefined,
      debug: () => { throw new Error('unexpected mirror failure') }
    }) })
    const cache = Reflect.get(service, 'briefCache'), clock = Reflect.get(service, 'lastAgentActionAt')
    cache.set('w', 'fixture')
    const unsubscribe = liveEventBus.subscribe(event => { if (event.workspaceId === 'w-j2-observer-fixture') effects.push('live') })
    const client = { query: async (sql: string, args: unknown[] = []) => { statements.push({ sql, args })
      return { rows: [], rowCount: 1 } } }
    const pool = {}
    try {
      const outer = async () => {
        const packet = await withPostgresTransactionClient(pool as any, client as any, () => run(async () => {
          Reflect.get(service, 'writeTaskFileMirrorsForTask').call(service, task())
          Reflect.get(service, 'invalidateCaches').call(service, 'w')
          Reflect.get(service, 'publishLiveEvent').call(service, 'task.updated', 'w-j2-observer-fixture', {})
          Reflect.get(service, 'logEvent').call(service, { action: 'fixture', entity: 'task' })
          service.noteAgentActionEvidence('actor')
          await Reflect.get(service, 'postChannelMessage').call(service, { topic: 'workspace/w/task/task', message: 'fixture notice', workspaceId: 'w' })
          assert.deepEqual(effects, [])
          assert.equal(cache.has('w'), true)
          assert.equal(clock.has('actor'), false)
        }))
        const insert = statements.find(x => x.sql.startsWith('INSERT INTO core_auth_outbox'))
        assert.ok(insert)
        assert.equal(JSON.parse(String(insert.args[7])).sourceTool, 'task_transition')
        if (failCommit) throw new Error('outer_commit_failed')
        await packet.afterCommit()
        await assert.rejects(packet.afterCommit(), /policy_denied/)
      }
      if (failCommit) {
        await assert.rejects(outer(), /outer_commit_failed/)
        assert.deepEqual(effects, [])
        assert.equal(cache.has('w'), true)
        assert.equal(clock.has('actor'), false)
      } else {
        await outer()
        assert.deepEqual(effects, ['mirror', 'live', 'log'])
        assert.equal(cache.has('w'), false)
        assert.equal(clock.has('actor'), true)
      }
    } finally { unsubscribe() }
  }
  const outbox = source('src/core/credentials/outbox.ts')
  assert.match(outbox, /'channel:write'/)
  const wakes = source('src/core/credentials/task-wake-dependencies.ts')
  assert.match(wakes, /maybeWakeAssignedAgentForTaskAsync: async \(\) => undefined/)
})

test('J2-09 legacy facade passes through; startup TLS diagnostics and QA wake key survive', async () => {
  const f = sqlFixture()
  await postgresConnectionForContext(f.pool as any).query('SELECT legacy')
  assert.deepEqual(f.calls, ['pool:SELECT legacy'])
  const pg = source('src/db/adapters/postgres.ts')
  assert.match(pg, /throw wrapPostgresStartupError\(error, this.connectionInfo, this.sslMode\)/)
  assert.match(pg, /sslMode = config.ssl/)
  assert.match(source('src/core/tasks-crud.ts'), /qaStageEntryAt/)
  assert.match(source('src/mcp/server.ts'), /sessionService.withVerifiedActor\(actor\?\.id\).updateTaskAsync/)
})

test('J2-10 deliberate import edges match the reviewed exact inventory', () => {
  const expected: Record<string, string[]> = {
    'src/core/tasks-crud.ts': ['./credentials/task-wake-dependencies.js', './credentials/task-agent-dependencies.js', './credentials/execution-context.js', './credentials/types.js', './credentials/task-input-policy.js', './credentials/dependency-overlay.js'],
    // legacy-context: the reviewed coexistence mode fence on registration and unregister writes (task 94812358).
    'src/core/service.ts': ['./credentials/execution-context.js', './credentials/outbox.js', './credentials/types.js', './credentials/briefs.js', './credentials/brief-consumer.js', './credentials/legacy-context.js'],
    'src/core/task-actor-guards.ts': ['./credentials/execution-context.js'],
    'src/db/adapters/postgres.ts': ['../postgres-transaction-context.js']
  }
  for (const [path, imports] of Object.entries(expected)) {
    const actual = [...source(path).matchAll(/^import .* from '([^']+)'/gm)].map(m => m[1]).filter(p => p.includes('/credentials/') || p.endsWith('/postgres-transaction-context.js'))
    assert.deepEqual(actual.sort(), imports.sort())
  }
  assert.match(source('src/mcp/core-dispatch.ts'), /from '..\/core\/credentials\/task-transition-port.js'/)
  assert.match(source('src/core/credentials/tool-policy.ts'), /from '..\/..\/mcp\/task-transition.js'/)
})

test('J2-11 namespace/actor/operator binding enforced before first writer read; session mismatch refuses', async () => {
  // Reject before a spy deps getter can be used; no full TasksCrudDeps mock or DB.
  for (const options of [
    { namespace: 'A', verifiedActorAgentId: 'actor', mcpSessionId: 'transport' },
    { namespace: 'B', verifiedActorAgentId: 'foreign', mcpSessionId: 'transport' },
    { namespace: 'B', verifiedActorAgentId: 'actor', mcpSessionId: 'transport', verifiedOperator: true },
    { namespace: 'B', verifiedActorAgentId: 'actor', mcpSessionId: 'foreign' }
  ]) {
    let reads = 0
    const deps = new Proxy({ options }, { get(target, key) {
      if (key === 'options') return target.options
      reads++
      throw new Error('unexpected dependency read')
    } })
    await assert.rejects(run(() => updateTaskAsync(deps as TasksCrudDeps, { id: 'task', status: 'in_progress' })), /policy_denied/)
    assert.equal(reads, 0)
  }
  // A constructor-only fake adapter performs no connection or initialization.
  const host = new MemoryService({ getAdapter: () => ({ engine: 'postgres' }) } as any)
  const originalOptions = Reflect.get(host, 'options')
  Reflect.set(host, 'options', { ...originalOptions, namespace: 'A', verifiedOperator: true, schedulerDisabled: false, autoContinueDisabled: false })
  await run(async () => {
    const scoped = host.withMcpSession('transport', undefined, 'session')
    const options = Reflect.get(scoped, 'options')
    assert.equal(options.namespace, 'B')
    assert.equal(options.verifiedActorAgentId, 'actor')
    assert.equal(options.verifiedOperator, false)
    assert.equal(options.schedulerDisabled, true)
    assert.equal(options.autoContinueDisabled, true)
    assert.throws(() => host.withMcpSession('foreign', undefined, 'session'), /scope_denied/)
    assert.throws(() => host.withMcpSession('transport', undefined, 'foreign'), /scope_denied/)
  })
  const service = source('src/core/service.ts')
  const binding = region(service, '  withMcpSession(', '\n  async init(')
  for (const fragment of ['namespace: core.actor.namespace', 'verifiedActorAgentId: core.actor.agentId', 'verifiedOperator: false', 'schedulerDisabled: true', 'autoContinueDisabled: true', 'mcpSessionId !== core.transportId', 'mcpRuntimeSessionId !== core.actor.runtimeSessionId']) assert.ok(binding.includes(fragment))
})

test('J2-12 action own-property guard refuses prototypes/non-string/unknown without resolver', async () => {
  for (const action of ['__proto__', 'constructor', 'toString', {}, null, 1, 'unknown']) {
    assert.equal(taskTransitionTargetStatus(action), null)
    assert.throws(() => assertCoreTaskTransitionRole(principal, action), /policy_denied/)
    let resolved = 0
    await assert.rejects(authorizeCoreTool(principal, 'task_transition', { ...input, action }, async () => { resolved++
      return null }), /policy_denied/)
    assert.equal(resolved, 0)
  }
  assert.equal(taskTransitionTargetStatus('claim_implementation'), 'in_progress')
})


test('J2-13 every dependency overlay preserves the poison getter without evaluation', async () => {
  let count = 0, reads = 0
  const options = { namespace: 'B', verifiedActorAgentId: 'actor', mcpSessionId: 'transport' }
  const marker = {}
  const base = {
    options, marker,
    get db() { count++
      throw new Error('poison') },
    getAdapter: () => ({ engine: 'postgres' }),
    getTaskById: () => null,
    // This fixture exercises the central writer dependency overlay, whose
    // ordinary row reader remains separate from the credential port reader.
    getTaskByIdAsync: async () => { reads++
      return null },
    getAgentInstanceById: () => null,
    getAgentInstanceByIdAsync: async () => null,
    listActiveAgentInstancesAsync: async () => [],
    maybeWakeAssignedAgentForTaskAsync: async () => undefined,
    maybeWakeRoleReadyAgentForTaskAsync: async () => undefined,
    maybeWakeStageBacklogAfterTransitionAsync: async () => undefined,
    maybeWakeLeadOnEmptyExecutableBacklogAsync: async () => undefined,
    maybeWakeLeadForEventAsync: () => undefined,
    maybeAutoContinueActorAsync: async () => undefined
  }
  await run(async () => {
    const agent = coreTaskAgentDependencies(base as any, 1000)
    const wake = coreTaskWakeDependencies(base)
    const overlay = overlayDependencies(base, { marker: {} })
    assert.equal(count, 0)
    for (const view of [agent, wake, overlay]) {
      assert.equal(view.options, options)
      assert.equal(view.getAdapter, base.getAdapter)
      assert.equal(Object.getOwnPropertyDescriptor(view, 'db')?.get, Object.getOwnPropertyDescriptor(base, 'db')?.get)
      assert.throws(() => view.db, /poison/)
    }
    assert.equal(agent.marker, marker)
    assert.equal(wake.marker, marker)
    assert.notEqual(agent.getAgentInstanceByIdAsync, base.getAgentInstanceByIdAsync)
    assert.notEqual(wake.maybeWakeAssignedAgentForTaskAsync, base.maybeWakeAssignedAgentForTaskAsync)
    const before = count
    await assert.rejects(updateTaskAsync(base as any, { id: 'task', expectedVersion: 'version', status: 'in_progress' }), /Task not found/)
    assert.equal(count, before)
    assert.equal(reads, 1)
  })
  assert.equal(coreTaskAgentDependencies(base as any, 1000), base)
  assert.equal(coreTaskWakeDependencies(base), base)
})

function callbackFixture() {
  const persisted = { id: 'actor', workspaceId: 'w', sessionId: 'session', family: 'codex', roles: ['reviewer', 'qa', 'lead'], isLead: true, leadState: 'locked', status: 'active', displayName: 'Fixture' }
  const sql: string[] = []
  const pool = { query: async (text: string) => { sql.push(text)
    return { rows: text.startsWith('SELECT id, recovery_successor_id') ? [{ id: 'actor', successor: null }] : [], rowCount: 0 } } }
  const service = new MemoryService({ getAdapter: () => ({ engine: 'postgres', requirePostgres: () => pool }) } as any)
  // The real service callback captures these raw readers, as production does.
  Reflect.set(service, 'getAgentInstanceByIdAsync', async () => persisted)
  Reflect.set(service, 'getWorkspaceByIdAsync', async () => ({ id: 'w', namespace: 'B', leadAgentId: 'actor' }))
  const validate = (status: TaskRecord['status'], previous: TaskRecord['status'], meta: Record<string, unknown> = {}) =>
    Reflect.get(service, 'validateTaskExecutionActorAsync').call(service, { workspaceId: 'w', ...meta }, status, 'task', 'actor', previous)
  return { service, persisted, validate, sql }
}

test('J2-14 real callback cannot borrow persisted review QA or lead roles', async () => {
  const f = callbackFixture()
  for (const [status, previous, role] of [['review_in_progress', 'ready_for_review', 'reviewer'], ['qa_in_progress', 'ready_for_qa', 'qa']] as const) {
    await assert.rejects(run(() => f.validate(status, previous)), new RegExp('requires.*' + role))
    // Legacy control retains the original wider roles.
    await f.validate(status, previous)
  }
  await assert.rejects(run(() => f.validate('done', 'tested')), /lead|delivery|QA|qa/)
  await assert.rejects(run(() => f.validate('in_progress', 'ready', { requiredRoles: ['reviewer'] })), /does not satisfy requiredRoles/)
  assert.deepEqual(f.persisted.roles, ['reviewer', 'qa', 'lead'])
})

test('J2-15 no observation based solo grant under principal; later SoD still refuses', async () => {
  const f = callbackFixture(), metadata = { workspaceId: 'w', implementerAgentId: 'actor' }
  Reflect.set(f.service, 'isOnlyUsableAgentInWorkspaceAsync', async () => { throw new Error('must not probe') })
  // The SoD callback's role predicates are ordinary pure guards; the principal
  // branch must return before consulting workspace liveness or granting a marker.
  Reflect.set(f.service, 'agentCoversStatusRole', () => true)
  await run(async () => {
    const out = await Reflect.get(f.service, 'withSingleAgentSodRelaxationMetadataAsync').call(f.service, metadata, 'review_in_progress', 'actor', f.persisted)
    assert.equal(out, metadata)
  })
  const reviewer = { ...principal, roles: ['reviewer'] }
  await assert.rejects(run(() => f.validate('review_in_progress', 'ready_for_review', metadata), reviewer), /cannot review their own implementation/)
})

test('J2-16 principal dispatchability uses matching owned session without terminal or process probes', async t => {
  let probes = 0
  t.mock.method(process, 'kill', () => { probes++
    throw new Error('process probe refused by fixture') })
  const stamp = new Date().toISOString()
  const row = { id: 'actor', workspaceId: 'w', namespace: 'B', family: 'codex', displayName: 'Fixture', roleJson: '["reviewer","qa","lead"]', sessionId: 'session', isLead: 1, leadState: 'locked', status: 'active', model: 'fixture', registeredAt: stamp, expiresAt: null, exitReason: null, metadataJson: '{}', agentUpdatedAt: stamp, sessionPid: null, sessionUpdatedAt: stamp, hasLiveTerminalBinding: 0, scopeValid: true, sessionEvidence: 'owned', sessionOwner: 'actor', sessionWorkspace: 'w', sessionStatus: 'active', observation: null }
  for (const change of ['valid', 'status', 'owner', 'namespace']) {
    const pool = {}, client = { query: async (sql: string) => ({ rows: sql.includes('pg_settings') ? [{ configured_ms: '1000' }] : [{ row_count: '1', decoded_bytes: String(Buffer.byteLength(JSON.stringify([row]))), escaped_bytes: String(6 * Buffer.byteLength(JSON.stringify([row]))), payload: [row] }] }) }
    const service = new MemoryService({ getAdapter: () => ({ engine: 'postgres' }) } as any)
    const deps = {
      getOptions: () => ({ agentHeartbeatTtlMs: 60000 }),
      getWorkspaceByIdAsync: async () => ({ id: 'w', namespace: change === 'namespace' ? 'A' : 'B', status: 'active', metadata: {} }),
      getRuntimeSessionByIdAsync: async () => ({ sessionId: 'session', workspaceId: 'w', agentId: change === 'owner' ? 'other' : 'actor', status: change === 'status' ? 'ended' : 'active' }),
      getTaskGraphAsync: async () => { throw new Error('tasks supplied: no graph read') }
    }
    Reflect.set(service, 'workspaceBriefsDeps', () => deps)
    const p = { ...principal, roles: ['reviewer'], roleCeiling: ['reviewer'] }
    const check = () => withPostgresTransactionClient(pool as any, client as any, () => run(() => service.getDispatchableAgentsAsync('w', { tasks: [] }), p))
    if (change === 'valid') {
      const packet = await check()
      assert.equal(packet.result.dispatchable.length, 1)
      assert.deepEqual(packet.result.dispatchable[0].roles, ['reviewer'])
    } else await assert.rejects(check(), /policy_denied/)
  }
  assert.equal(probes, 0)
})

test('J2-17 credential floor override or weakening refuses before delegated reads', async () => {
  const service = new MemoryService({ getAdapter: () => ({ engine: 'postgres' }) } as any)
  let reads = 0
  Reflect.set(service, 'capabilityFloorDeps', () => { reads++
    throw new Error('must not delegate') })
  for (const input of [{ overrideWritten: true, protectedFloorWeakened: false }, { overrideWritten: false, protectedFloorWeakened: true }]) {
    await assert.rejects(run(async () => Reflect.get(service, 'assertTaskCapabilityFloorAsync').call(service, input)), /policy_denied/)
  }
  assert.equal(reads, 0)
})
