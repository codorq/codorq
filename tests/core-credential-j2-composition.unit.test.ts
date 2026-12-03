import test from 'node:test'
import assert from 'node:assert/strict'
import { CoreCredentialAuthority } from '../src/core/credentials/authority.js'
import type { CoreActor, CoreCredential, CredentialStore, CredentialTransaction, Enrollment } from '../src/core/credentials/types.js'
import { bindCoreTaskWriter, type CoreTaskWriterHost } from '../src/core/credentials/task-transition-port.js'
import { currentCorePrincipal, deferCoreCommitObserver, withCoreExecution } from '../src/core/credentials/execution-context.js'
import { createCoreMcpRequestGuard } from '../src/mcp/core-dispatch.js'
import { withPostgresTransactionClient, postgresConnectionForContext } from '../src/db/postgres-transaction-context.js'
import { getTaskGraphAsync } from '../src/core/task-graph-records.js'
import { MemoryService, type TaskRecord } from '../src/core/service.js'
import { getPostgresTaskVersion } from '../src/core/tasks-service.js'

// SOURCE / UNRUN. Fake transactional registry and SQL client only. The broad
// MemoryService import closure needs separate admission; no Pool or listener.
const actor: CoreActor = { installationId: 'i', workspaceId: 'w', namespace: 'B', agentId: 'actor', runtimeSessionId: 'session', family: 'codex', generation: 1, mode: 'core-credential' }
const row = (): TaskRecord => ({ id: 'task', listId: 'B::workspace-w', title: 'Fixture', status: 'ready', priority: 2, complexity: 1, createdAt: 'created', updatedAt: 'version', metadata: { workspaceId: 'w', namespace: 'B', delivery: { fixture: true } } })
const policy = async () => ({ ...actor, roles: ['dev', 'reviewer', 'qa', 'lead'], active: true, familyEnabled: true, workspaceAvailable: true })
const input = { taskId: 'task', expectedVersion: 'version', action: 'claim_implementation' }

class Store implements CredentialStore {
  state = { actors: {} as Record<string, CoreActor>, credentials: {} as Record<string, CoreCredential>, enrollments: {} as Record<string, Enrollment>, task: row(), notices: [] as string[] }
  staged: typeof this.state | undefined
  calls: string[] = []
  commits = 0
  rollbacks = 0
  graphMode: 'empty' | 'overflow' | 'mismatch' = 'empty'
  pool = { query: async () => { throw new Error('raw pool query forbidden') }, connect: async () => { throw new Error('raw pool connection forbidden') } }
  client = { query: async (sql: string, args: unknown[] = []) => {
    this.calls.push(sql)
    const state = this.staged
    assert.ok(state)
    if (sql === 'SELECT fixture_task') return { rows: [state.task], rowCount: 1 }
    if (sql === 'UPDATE fixture_task') {
      const update = args[0] as { status: TaskRecord['status'] }
      state.task = { ...state.task, status: update.status, updatedAt: 'next' }
      state.notices.push('transactional fixture notice')
      return { rows: [state.task], rowCount: 1 }
    }
    if (sql === 'SELECT nested_promotion_failure') throw new Error('synthetic nested promotion SQL failure')
    if (sql.includes('set_config')) return { rows: [{ configured_ms: '1000' }] }
    if (sql.includes('core_graph_list')) return { rows: [{ row_count: '1', byte_count: '100', payload: [{ id: 'B::workspace-w', title: 'Fixture', agent: 'codex', projectPath: null, tags: '', createdAt: 'created', updatedAt: 'version', metadataJson: '{}' }] }] }
    if (sql.includes('core_graph_tasks')) return { rows: [{ row_count: this.graphMode === 'overflow' ? '257' : this.graphMode === 'mismatch' ? '1' : '0', byte_count: '100', payload: this.graphMode === 'overflow' ? null : this.graphMode === 'mismatch' ? [{ id: 'foreign-blocker', scopeValid: false }] : [] }] }
    if (sql.includes('core_graph_dependencies') || sql.includes('core_graph_releases')) return { rows: [{ row_count: '0', byte_count: '100', payload: [] }] }
    throw new Error('unexpected fixture SQL')
  } }
  async transaction<T>(operation: (tx: CredentialTransaction) => Promise<T>): Promise<T> {
    const state = structuredClone(this.state)
    this.staged = state
    try {
      const result = await withPostgresTransactionClient(this.pool as any, this.client as any, () => operation({
        installationGeneration: 1,
        assertExternalFenceCurrent: () => undefined,
        advanceInstallationGeneration: async () => { throw new Error('not used by fixture') },
        getActor: async id => state.actors[id] ?? null,
        putActor: async value => { state.actors[value.agentId] = value },
        getCredential: async hash => Object.values(state.credentials).find(value => value.tokenHash === hash) ?? null,
        getCredentialById: async id => state.credentials[id] ?? null,
        putCredential: async value => { state.credentials[value.id] = value },
        getEnrollment: async hash => state.enrollments[hash] ?? null,
        putEnrollment: async value => { state.enrollments[value.tokenHash] = value },
        audit: async () => undefined
      }))
      this.state = state
      this.commits++
      return result
    } catch (error) {
      this.rollbacks++
      throw error
    } finally { this.staged = undefined }
  }
}
async function fixture() {
  const store = new Store(), authority = new CoreCredentialAuthority(store, 'i', () => 1000)
  const grant = await authority.prepareEnrollment({ actor, scopes: ['task:write'], roleCeiling: ['dev', 'reviewer', 'qa'], issuer: 'fixture' })
  const issued = await authority.consumeEnrollment(grant.secret)
  await authority.activateCredential(issued.credentialId, async () => undefined)
  const generation = await authority.bind(issued.secret, { transportId: 'transport', previousTransportId: null, expectedGeneration: 0 })
  store.calls.length = 0
  store.commits = 0
  store.rollbacks = 0
  return { store, authority, issued, lease: { transportId: 'transport', bindingGeneration: generation } }
}

function guarded(f: Awaited<ReturnType<typeof fixture>>, afterWrite?: () => Promise<void>, foreign = false, args: Record<string, unknown> = input) {
  const counts = { bound: 0, read: 0, write: 0, legacy: 0, effects: 0 }
  const host: CoreTaskWriterHost = {
    withMcpSession: (transport, socket, runtimeSession) => {
      counts.bound++
      assert.equal(transport, 'transport')
      assert.equal(socket, undefined)
      assert.equal(runtimeSession, 'session')
      return {
        getTaskForCoreTransitionAsync: async () => {
          counts.read++
          return (await postgresConnectionForContext(f.store.pool as any).query('SELECT fixture_task')).rows[0]
        },
        updateTaskAsync: async update => {
          counts.write++
          assert.equal(update.actorAgentId, 'actor')
          const result = await postgresConnectionForContext(f.store.pool as any).query('UPDATE fixture_task', [update])
          deferCoreCommitObserver('fixture after commit', () => {
            assert.equal(f.store.staged, undefined)
            counts.effects++
          })
          await afterWrite?.()
          return result.rows[0]
        }
      }
    }
  }
  const guard = createCoreMcpRequestGuard(f.authority, {
    policy,
    resolveTarget: async () => ({ workspaceId: foreign ? 'foreign' : 'w', namespace: 'B' }),
    briefReadPorts: () => { throw new Error('Brief readers not supplied by this fixture') },
    taskWriter: principal => bindCoreTaskWriter(host, principal)
  }, () => ({ secret: f.issued.secret, lease: f.lease }))
  const call = () => guard.tool({ method: 'tools/call', params: { name: 'task_transition', arguments: args } }, async () => { counts.legacy++
    return {} })
  return { call, counts }
}

test('composition guard dispatch reaches row-only bound writer and commits observers once', async () => {
  const f = await fixture(), g = guarded(f)
  const result = await g.call()
  assert.equal(result.isError, undefined)
  assert.equal(f.store.state.task.status, 'in_progress')
  assert.equal(f.store.commits, 1)
  assert.deepEqual(g.counts, { bound: 1, read: 1, write: 1, legacy: 0, effects: 1 })
  assert.deepEqual(f.store.calls, ['SELECT fixture_task', 'UPDATE fixture_task'])
})

test('foreign authoritative target refuses before binding row writer or legacy handler', async () => {
  const f = await fixture(), g = guarded(f, undefined, true)
  assert.equal((await g.call()).isError, true)
  assert.deepEqual(g.counts, { bound: 0, read: 0, write: 0, legacy: 0, effects: 0 })
  assert.deepEqual(f.store.calls, [])
  assert.equal(f.store.state.task.status, 'ready')
})

test('actual credential transition reader uses one exact bounded transaction query and preserves scope and xmin', async () => {
  const cases = ['valid', 'prefix', 'list', 'workspace', 'namespace', 'workflow', 'child',
    'foreign-parent', 'missing-parent', 'cycle', 'summary-mismatch', 'duplicate-scope', 'scope-overflow', 'missing-version', 'missing']
  for (const change of cases) {
    const f = await fixture(), calls: string[] = []
    const metadata: Record<string, unknown> = { workspaceId: change === 'workspace' ? 'foreign' : 'w',
      namespace: change === 'namespace' ? 'A' : 'B', delivery: { fixture: true } }
    if (['child', 'foreign-parent', 'missing-parent', 'cycle', 'summary-mismatch'].includes(change)) {
      metadata.parentTaskId = 'summary'
      metadata.summaryTaskId = change === 'summary-mismatch' ? 'another-summary' : 'summary'
    }
    const id = change === 'prefix' ? 'task-other' : 'task'
    const scope = [{ id, listId: 'B::workspace-w', metadata, workflowWorkspaceIds: change === 'workflow' ? ['foreign'] : [] }]
    if (['child', 'foreign-parent', 'cycle', 'summary-mismatch'].includes(change)) scope.push({
      id: 'summary', listId: 'B::workspace-w', metadata: { workspaceId: change === 'foreign-parent' ? 'foreign' : 'w',
        namespace: 'B', ...(change === 'cycle' ? { parentTaskId: 'task' } : {}) }, workflowWorkspaceIds: ['w'] })
    if (change === 'duplicate-scope') scope.push(scope[0])
    if (change === 'scope-overflow') while (scope.length < 129) scope.push(scope[0])
    const raw = { id, listId: change === 'list' ? 'A::workspace-w' : 'B::workspace-w', title: 'Fixture',
      description: null, status: 'ready', priority: 2, complexity: 1, ownerAgent: null, tags: '', createdAt: 'created',
      updatedAt: 'version', rowVersion: change === 'missing-version' ? undefined : 'xmin-version',
      metadataJson: JSON.stringify(metadata), lastMcpSessionId: null, releaseId: null, releaseExecution: null, transitionScope: scope }
    const client = { query: async (sql: string, args: unknown[]) => {
      calls.push(sql)
      assert.deepEqual(args, ['task'], 'exact task identity stays a bound parameter')
      assert.match(sql, /WITH RECURSIVE transition_scope/)
      assert.match(sql, /WHERE t.id = \$1/)
      assert.doesNotMatch(sql, /LIKE|task_dependencies|core_graph_|living_brief/)
      assert.match(sql, /c.depth < 127/)
      assert.match(sql, /NOT p.id = ANY/)
      assert.match(sql, /octet_length\(to_jsonb\(r\)::text\) <= 131072/)
      assert.match(sql, /LIMIT 1/)
      return { rows: change === 'missing' ? [] : [{ payload: raw }] }
    } }, pool = {}
    const adapter = { engine: 'postgres', requirePostgres: () => { throw new Error('detached pool reader forbidden') } }
    const service = new MemoryService({ getAdapter: () => adapter } as any)
    const principal = await f.authority.withRequest({ secret: f.issued.secret, ...f.lease, scope: 'task:write' }, policy,
      async (_tx, current) => current)
    const read = () => withPostgresTransactionClient(pool as any, client as any, () => withCoreExecution(principal,
      () => bindCoreTaskWriter(service, principal).getTask('task'), 'task_transition'))
    if (change === 'valid' || change === 'child') {
      const result = (await read()).result!
      assert.equal(result.id, 'task')
      assert.equal(result.updatedAt, 'version')
      assert.equal(getPostgresTaskVersion(result), 'xmin-version', 'snapshot token stays available for CAS')
      assert.deepEqual(result.metadata?.delivery, { fixture: true })
      assert.equal(result.workflow, undefined, 'transition reader does not enrich public detail')
    } else if (change === 'missing') assert.equal((await read()).result, null)
    else await assert.rejects(read(), change === 'scope-overflow' ? /core_query_limit/ : /scope_denied/)
    assert.equal(calls.length, 1, change)
  }
})

test('guard refuses complete graph overflow and mismatched rows without partial transition or observers', async () => {
  for (const mode of ['overflow', 'mismatch'] as const) {
    const f = await fixture()
    f.store.graphMode = mode
    const deps = { namespace: 'B', adapter: { engine: 'postgres', requirePostgres: () => { throw new Error('no raw graph pool') } } }
    const g = guarded(f, async () => { await getTaskGraphAsync(deps as any, 'B::workspace-w') })
    assert.equal((await g.call()).isError, true)
    assert.equal(f.store.state.task.status, 'ready')
    assert.deepEqual(f.store.state.notices, [])
    assert.equal(g.counts.effects, 0)
    assert.equal(f.store.rollbacks, 1)
    assert.equal(f.store.calls.some(sql => sql.includes('core_graph_dependencies')), false)
  }
})

test('5965 pass_qa promotion catch cannot hide queryFailed; outer row and notices roll back', async () => {
  for (const failNested of [false, true]) {
    const f = await fixture(), service = new MemoryService({ getAdapter: () => ({ engine: 'postgres' }) } as any)
    f.store.state.task.status = 'qa_in_progress'
    f.store.state.task.metadata = { ...f.store.state.task.metadata, completionPolicy: 'non_git' }
    let caught = 0, nested = 0
    Reflect.set(service, 'options', { ...Reflect.get(service, 'options'), namespace: 'B', verifiedActorAgentId: 'actor', mcpSessionId: 'transport', schedulerDisabled: true, autoContinueDisabled: true, runtimeLogger: { warn: () => { caught++ } } })
    Reflect.set(service, 'getTaskGraphAsync', async () => ({ tasks: failNested ? [{ ...row(), id: 'dependent', status: 'blocked', blockedBy: [] }] : [], dependencies: failNested ? [{ taskId: 'dependent', dependsOnTaskId: 'task', depType: 'blocks' }] : [] }))
    Reflect.set(service, 'tasksCrudDeps', () => ({
      options: { namespace: 'B', verifiedActorAgentId: 'actor', mcpSessionId: 'transport' },
      getAdapter: () => ({ engine: 'postgres' }),
      getTaskByIdAsync: async () => {
        nested++
        assert.equal(currentCorePrincipal()?.actor.agentId, 'actor')
        await postgresConnectionForContext(f.store.pool as any).query('SELECT nested_promotion_failure')
        return null
      }
    }))
    // Real guard/typed pass_qa mapping and the real service promotion loop/catch
    // and updateTaskAsync entry. Main writer is the transactional contract double.
    // Inject at nested writer's first row read, after its binding assertion.
    const g = guarded(f, async () => {
      assert.equal(f.store.staged?.task.status, 'done')
      await Reflect.get(service, 'maybePromoteUnblockedTasksAsync').call(service, f.store.staged?.task, 'actor')
    }, false, { ...input, action: 'pass_qa' })
    const result = await g.call()
    assert.equal(result.isError, failNested ? true : undefined)
    assert.equal(nested, failNested ? 1 : 0)
    assert.equal(caught, failNested ? 1 : 0)
    assert.equal(f.store.state.task.status, failNested ? 'qa_in_progress' : 'done')
    assert.deepEqual(f.store.state.notices, failNested ? [] : ['transactional fixture notice'])
    assert.equal(f.store.rollbacks, failNested ? 1 : 0)
    assert.equal(g.counts.effects, failNested ? 0 : 1)
  }
})
