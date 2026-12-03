import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readCoreWorkspaceMyWork, readCoreWorkspaceBrief, readCoreAgentBrief, type CoreBriefReadPorts, type CoreBriefContinuation } from '../src/core/credentials/brief-consumer.js'
import type { OwnedCoreCheckpoint } from '../src/core/credentials/owned-checkpoint.js'
import { withCoreExecution, currentCorePrincipal } from '../src/core/credentials/execution-context.js'
import type { CorePrincipal } from '../src/core/credentials/types.js'
import type { CoreBriefContext } from '../src/core/credentials/brief-context.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'
import type { TaskGraph, TaskGraphNode } from '../src/core/task-record-types.js'
import { listRoleReadyWorkForAgentWithCapabilities as legacyQueue } from '../src/core/workspace-briefs.js'
import { listRoleReadyWorkForAgentWithCapabilities as coreQueue } from '../src/core/brief-queue-policy.js'
import { capabilityTierMapFrom, resolveAgentTierFromMap, resolveAgentRoutingScoreFromMap, taskRequiredRolesForCapability } from '../src/core/capability-router.js'
import { defaultGlobalAgentFamilyPolicy, defaultWorkspaceAgentFamilyPolicy, evaluateEffectiveAgentFamilyPolicy } from '../src/core/agent-family-policy.js'
import { MemoryService } from '../src/core/service.js'
import type pg from 'pg'
import { bindCoreBriefPorts } from '../src/core/credentials/briefs.js'
import { PostgresCredentialTransaction } from '../src/core/credentials/postgres-store.js'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'

function fixture(scopes: CorePrincipal['scopes'] = ['work:read']) {
  const principal: CorePrincipal = { credentialId: 'credential', credentialExpiresAt: Date.now() + 60_000,
    actor: { installationId: 'installation', workspaceId: 'workspace', namespace: 'work', agentId: 'own', runtimeSessionId: 'session', family: 'codex', generation: 1, mode: 'core-credential' },
    scopes, roles: ['dev'], roleCeiling: ['dev'], transportId: 'transport', bindingGeneration: 1 }
  const me: AgentInstanceRecord = { id: 'own', agentInstanceId: 'own', workspaceId: 'workspace', family: 'codex', displayName: 'Alpha', logicalName: 'alpha', operatorLabel: 'alpha',
    roles: ['dev', 'reviewer', 'lead'], sessionId: 'session', isLead: true, isLive: true, status: 'active', registeredAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString(), model: 'fixture', metadata: { quotaBlocked: false } }
  const task = (id: string, status: TaskGraphNode['status'] = 'ready', metadata: Record<string, unknown> = {}): TaskGraphNode => ({
    id, listId: 'work::workspace-workspace', title: `Task ${id}`, status, priority: 1, complexity: 3,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), metadata: { workspaceId: 'workspace', namespace: 'work', requiredRoles: ['dev'], ...metadata }, dependsOn: [], blockedBy: [], isReady: status === 'ready' })
  const graph: TaskGraph = { list: { id: 'work::workspace-workspace', title: 'Tasks', createdAt: '', updatedAt: '', metadata: { workspaceId: 'workspace', namespace: 'work' } },
    tasks: [task('assigned', 'in_progress', { assignedAgentId: 'own' }), task('ready')], dependencies: [] }
  const context: CoreBriefContext = { workspace: { id: 'workspace', namespace: 'work', title: 'Workspace', status: 'active', metadata: {}, operatorHolds: [] },
    ownSession: { sessionId: 'session', agentId: 'own', workspaceId: 'workspace', status: 'active' },
    effectiveFamilyPolicy: evaluateEffectiveAgentFamilyPolicy(defaultGlobalAgentFamilyPolicy(), defaultWorkspaceAgentFamilyPolicy()) }
  const calls: string[] = []
  const ports: CoreBriefReadPorts = { principal, heartbeatTtlMs: 600_000,
    queuePolicy: { getOptions: () => ({ agentHeartbeatTtlMs: 600_000 }), capabilityTierMapFrom, resolveAgentTierFromMap, resolveAgentRoutingScoreFromMap, taskRequiredRolesForCapability },
    assertCurrent() { assert.equal(currentCorePrincipal(), principal) }, checkExternalFence() { calls.push('fence') },
    async readContext() { calls.push('context'); return context }, async readRoster() { calls.push('roster'); return [me] },
    async readBoundedGraph() { calls.push('graph'); return graph }, async readCapabilityPolicy() { calls.push('capability'); return [{ family: 'codex', model: 'fixture', capabilityTier: 5, status: 'active' }] },
    async readFindingSignals() { calls.push('findings'); return { openFindings: [], recentResults: [], openFindingsTotal: 0, recentResultsTotal: 0 } },
    async readChannelTopic(topic) { calls.push('channel'); return { ok: true, ownership: 'core-workspace', workspaceId: 'workspace', topic, hasMore: false, nextCursor: null, messages: [] } },
    async readOwnedMemory() { calls.push('memory'); return [] },
    async readOwnedCheckpoint() { calls.push('checkpoint'); return null } }
  const run = <T>(op: () => Promise<T>) => withCoreExecution(principal, op).then(value => value.result)
  return { ports, principal, graph, task, context, calls, run, me }
}

test('B01 all three stateless full views need only work:read and have no write port', async () => {
  const f = fixture()
  for (const read of [readCoreWorkspaceMyWork, readCoreWorkspaceBrief, readCoreAgentBrief]) {
    const result = await f.run(() => read(f.ports, {}))
    assert.equal(result.profile, 'core-brief-v1')
    assert.equal(result.cursorSemantics, 'none-full-view')
    assert.deepEqual(result.assignedToMe.map(row => row.id), ['assigned'])
    assert.deepEqual(result.readyForMyRoles.dev?.map(row => row.id), ['ready'])
    assert.deepEqual(result.excludedAssigned, [])
    assert.deepEqual(result.roles, ['dev'])
    assert.equal(result.coverage.channels.state, 'scope_denied')
  }
  assert.ok(f.calls.every(call => ['graph', 'roster', 'capability', 'findings', 'checkpoint', 'context', 'fence'].includes(call)))
  assert.equal(Object.hasOwn(f.ports, 'touchLiveness'), false)
})

test('B02 ACK/non-full cursors and forbidden arguments refuse before domain reads', async () => {
  for (const args of [{ acknowledgeCursor: 'old' }, { acknowledgeCursor: null }, { acknowledgeCursor: undefined }, { cursor: 'old' }, { cursor: null }, { callerVerified: true }, { identityProof: 'fake' }, { observeCurrentModel: true }, { activeMcpSessionIds: [] }, { pid: 1 }]) {
    const f = fixture()
    await assert.rejects(f.run(() => readCoreWorkspaceMyWork(f.ports, args)), /scope_denied/)
    assert.deepEqual(f.calls, [])
  }
})

test('B03 exact principal scope and own agent only, no legacy role or predecessor borrowing', async () => {
  for (const args of [{ workspaceId: 'foreign' }, { namespace: 'global' }, { agentId: 'predecessor' }]) {
    const f = fixture()
    await assert.rejects(f.run(() => readCoreAgentBrief(f.ports, args)), /scope_denied/)
    assert.deepEqual(f.calls, [])
  }
  const f = fixture()
  f.graph.tasks.push(f.task('review', 'ready_for_review', { requiredRoles: ['reviewer'] }))
  const result = await f.run(() => readCoreWorkspaceMyWork(f.ports, {}))
  assert.equal(result.readyForMyRoles.reviewer, undefined)
  assert.equal(result.roles.includes('lead'), false)
})

test('B04 shared pure legacy/core queue policy yields identical order and explicit SoD/family/dependency filters', () => {
  const f = fixture()
  const me = { ...f.me, roles: ['dev'] as AgentInstanceRecord['roles'] }
  f.graph.tasks.push(f.task('wrong-family', 'ready', { eligibility: { families: ['claude'] } }))
  f.graph.tasks.push({ ...f.task('blocked'), blockedBy: ['assigned'], isReady: false })
  const capabilities = [{ family: 'codex', model: 'fixture', capabilityTier: 5, status: 'active' as const }]
  const a = legacyQueue(f.ports.queuePolicy, f.graph, me, [me], capabilities)
  const b = coreQueue(f.ports.queuePolicy, f.graph, me, [me], capabilities)
  assert.deepEqual(a, b)
  assert.deepEqual(b.dev?.map(row => row.id), ['ready'])
  const reviewer = { ...me, roles: ['reviewer'] as AgentInstanceRecord['roles'] }
  f.graph.tasks.push(f.task('own-review', 'ready_for_review', { requiredRoles: ['reviewer'], lastImplementerAgentId: 'own' }))
  assert.equal(Object.values(coreQueue(f.ports.queuePolicy, f.graph, reviewer, [reviewer], [])).flat().some(row => row.id === 'own-review'), false)
})

test('B05 dispatch exclusions preserve active/blocked ownership and expose not-started assignments read-only', async () => {
  for (const [kind, reason] of [
    ['hold', 'paused'], ['pause', 'paused'], ['quota', 'quota_blocked'],
    ['adapter', 'adapter_transport_stalled'], ['disabled-family', 'agent_family_disabled']
  ] as const) {
    const f = fixture()
    f.graph.tasks.push(f.task('assigned-ready', 'ready', { assignedAgentId: 'own' }),
      f.task('assigned-blocked', 'blocked', { assignedAgentId: 'own' }),
      f.task('assigned-review', 'review_in_progress', { assignedAgentId: 'own' }),
      f.task('assigned-qa', 'qa_in_progress', { assignedAgentId: 'own' }))
    if (kind === 'hold') f.context.workspace.status = 'draining'
    if (kind === 'pause') f.me.metadata = { quotaBlocked: false, paused: true }
    if (kind === 'quota') f.me.metadata = { quotaBlocked: true }
    if (kind === 'adapter') f.me.metadata = { quotaBlocked: false, adapterTransportStatus: 'failed' }
    if (kind === 'disabled-family') {
      const policy = defaultWorkspaceAgentFamilyPolicy()
      policy.codex.mode = 'disabled'
      f.context.effectiveFamilyPolicy = evaluateEffectiveAgentFamilyPolicy(defaultGlobalAgentFamilyPolicy(), policy)
    }
    for (const read of [readCoreWorkspaceMyWork, readCoreWorkspaceBrief, readCoreAgentBrief]) {
      const result = await f.run(() => read(f.ports, {}))
      assert.equal(result.dispatchability.excluded, true)
      assert.equal(result.dispatchability.reason, reason)
      assert.deepEqual(result.readyForMyRoles, {})
      assert.deepEqual(result.assignedToMe.map(row => row.id).sort(), ['assigned', 'assigned-blocked', 'assigned-qa', 'assigned-review'])
      assert.deepEqual(result.myInProgress.map(row => row.id).sort(), ['assigned', 'assigned-qa', 'assigned-review'])
      assert.deepEqual(result.myBlocked.map(row => row.id), ['assigned-blocked'])
      assert.deepEqual(result.excludedAssigned.map(row => row.id), ['assigned-ready'])
      assert.equal(result.excludedAssigned[0].readOnly, true)
      assert.equal(result.excludedAssigned[0].reason, reason)
      assert.equal(result.excludedAssigned[0].details, result.dispatchability.details)
      for (const key of ['claimMode', 'queuePosition', 'queueReasons', 'visibilityReason']) assert.equal(Object.hasOwn(result.excludedAssigned[0], key), false)
    }
  }
})

test('B06 full graph overflow/foreign nodes, roster and capability failure are whole refusals', async () => {
  for (const mutate of [(f: ReturnType<typeof fixture>) => { f.graph.tasks = Array.from({ length: 257 }, (_, i) => f.task(String(i))) },
    (f: ReturnType<typeof fixture>) => { f.graph.tasks[0].metadata = { workspaceId: 'foreign' } },
    (f: ReturnType<typeof fixture>) => { f.graph.dependencies.push({ taskId: 'ready', dependsOnTaskId: 'foreign', depType: 'blocks', createdAt: '' }) },
    (f: ReturnType<typeof fixture>) => { f.me.workspaceId = 'foreign' }]) {
    const f = fixture(); mutate(f)
    await assert.rejects(f.run(() => readCoreWorkspaceMyWork(f.ports, {})), /scope_denied/)
  }
  const f = fixture(); f.ports.readCapabilityPolicy = async () => { throw new Error('core_query_limit') }
  await assert.rejects(f.run(() => readCoreWorkspaceMyWork(f.ports, {})), /core_query_limit/)
})

test('B07 bounded finding flags/counts retained and reader failure never becomes empty success', async () => {
  const f = fixture()
  f.ports.readFindingSignals = async (detail, recent) => { assert.equal(detail, 'full'); assert.equal(recent, true); return { openFindings: [], recentResults: [], openFindingsTotal: 17, recentResultsTotal: 100 } }
  const result = await f.run(() => readCoreWorkspaceMyWork(f.ports, { detail: 'full' }))
  assert.equal(result.findings.openFindingsTotal, 17)
  f.ports.readFindingSignals = async () => { throw new Error('fixture finding read failure') }
  await assert.rejects(f.run(() => readCoreWorkspaceMyWork(f.ports, {})), /fixture finding/)
})

test('B08 canonical channel scope, audience and per-topic continuation remain explicit', async () => {
  const f = fixture(['work:read', 'channel:read'])
  const topics: string[] = []
  f.ports.readChannelTopic = async topic => { topics.push(topic); return { ok: true, ownership: 'core-workspace', workspaceId: 'workspace', topic, hasMore: true, nextCursor: 'owned-page',
    messages: [{ topic, sender: 'peer', messageId: topic, message: 'Instruction', timestamp: new Date().toISOString(), persisted: true, delivered: false,
      metadata: { type: 'instruction', audience: [{ type: 'agent', agentId: 'foreign' }] }, provenance: { identityMode: 'core-credential', authorAgentId: 'peer', contentHash: 'a'.repeat(64) } }] } }
  const result = await f.run(() => readCoreWorkspaceMyWork(f.ports, {}))
  assert.ok(topics.every(topic => topic.startsWith('workspace/workspace/')))
  assert.equal(topics.some(topic => topic.endsWith('/role/lead')), false)
  assert.deepEqual(result.channelAttention, [])
  assert.equal(result.coverage.channels.state, 'partial')
  if (result.coverage.channels.state === 'partial') { assert.equal(result.coverage.channels.paginationComplete, false); assert.ok(result.coverage.channels.pages.every(page => page.nextCursor === 'owned-page')) }
})

test('B09 channel corruption refuses whole view, absent scope does not inspect contents', async () => {
  const f = fixture(['work:read', 'channel:read']); f.ports.readChannelTopic = async () => { throw new Error('scope_denied') }
  await assert.rejects(f.run(() => readCoreWorkspaceMyWork(f.ports, {})), /scope_denied/)
  const denied = fixture(); denied.ports.readChannelTopic = async () => { throw new Error('must not read') }
  assert.equal((await denied.run(() => readCoreWorkspaceMyWork(denied.ports, {}))).channelAttention, undefined)
})

test('B10 owned memory is hash-referenced partial sample, scope omission and corruption explicit', async () => {
  const f = fixture(['work:read', 'memory:read'])
  const content = 'x'.repeat(400), hash = createHash('sha256').update(content).digest('hex')
  f.ports.readOwnedMemory = async () => Array.from({ length: 4 }, (_, i) => ({ id: String(i), reference: `core-memory:${i}@${hash}`, workspaceId: 'workspace', namespace: 'work', authorAgentId: 'peer', originSessionId: 'origin', kind: 'capture', state: 'captured', content, contentHash: hash, version: 1 }))
  const result = await f.run(() => readCoreWorkspaceMyWork(f.ports, {}))
  assert.equal(result.ownedMemory?.length, 3); assert.equal(result.ownedMemory?.[0].excerpt.length, 300)
  assert.equal(result.coverage.memory.state, 'partial')
  f.ports.readOwnedMemory = async () => [{ id: 'bad', reference: 'bad', workspaceId: 'foreign', namespace: 'work', authorAgentId: 'peer', originSessionId: 'origin', kind: 'capture', state: 'captured', content, contentHash: hash, version: 1 }]
  await assert.rejects(f.run(() => readCoreWorkspaceMyWork(f.ports, {})), /scope_denied/)
})

test('B11 service credential branches refuse before poison legacy getters, cache or bodies', async () => {
  const f = fixture()
  const poison = new Proxy({} as MemoryService, { get() { throw new Error('legacy getter reached') } })
  await assert.rejects(f.run(() => MemoryService.prototype.workspaceMyWork.call(poison, 'workspace', 'own')), /credential_feature_incomplete/)
  await assert.rejects(f.run(() => MemoryService.prototype.workspaceBrief.call(poison, 'workspace')), /credential_feature_incomplete/)
  await assert.rejects(f.run(() => MemoryService.prototype.agentBrief.call(poison, 'workspace', 'own')), /credential_feature_incomplete/)
  await withPostgresTransactionClient({} as pg.Pool, { query: async () => { throw new Error('unexpected query') } } as unknown as pg.PoolClient,
    () => f.run(async () => {
      const tx = new PostgresCredentialTransaction('installation', 'request', 1, () => undefined)
      const bound = bindCoreBriefPorts(tx, f.principal, new Proxy({ getTaskGraphAsync: async () => f.graph }, {
        get(target, property, receiver) { if (property !== 'getTaskGraphAsync') throw new Error('poison legacy host getter'); return Reflect.get(target, property, receiver) }
      }))
      assert.equal(bound.principal, f.principal)
      assert.deepEqual(await bound.readBoundedGraph(), f.graph)
    }))
})

test('B12 detached request and expiry cannot fall through to legacy', async () => {
  const f = fixture(); let late: () => Promise<unknown> = async () => undefined
  await f.run(async () => { late = () => readCoreWorkspaceMyWork(f.ports, {}); return undefined })
  await assert.rejects(late(), /authentication_required/)
  const expired = fixture(); expired.principal.credentialExpiresAt = Date.now() - 1
  await assert.rejects(expired.run(() => readCoreWorkspaceMyWork(expired.ports, {})), /authentication_required/)
  assert.deepEqual(expired.calls, [])
})

test('B13 every full view rereads, includes removals, has no receipt or event-delta fields', async () => {
  const f = fixture()
  const first = await f.run(() => readCoreWorkspaceMyWork(f.ports, { cursor: 'full' }))
  f.graph.tasks = [f.task('replacement')]
  const second = await f.run(() => readCoreWorkspaceMyWork(f.ports, {}))
  assert.equal(first.assignedToMe[0].id, 'assigned'); assert.deepEqual(second.assignedToMe, [])
  for (const key of ['nextCursor', 'responseSequence', 'noChange', 'unchangedIds', 'changesSinceLastCheck']) assert.equal(Object.hasOwn(second, key), false)
  assert.equal(f.calls.filter(call => call === 'graph').length, 2)
})

test('B14 output serialization/size/fence failures reject without domain writes', async () => {
  const f = fixture(); f.context.workspace.title = 'x'.repeat(1024 * 1024)
  await assert.rejects(f.run(() => readCoreWorkspaceMyWork(f.ports, {})), /core_response_too_large/)
  const fence = fixture(); fence.ports.checkExternalFence = () => { throw new Error('fixture fence failure') }
  await assert.rejects(fence.run(() => readCoreWorkspaceMyWork(fence.ports, {})), /fixture fence/)
  const serialization = fixture(); serialization.ports.readFindingSignals = async () => ({ openFindings: [], recentResults: [], openFindingsTotal: 0, recentResultsTotal: 0, toJSON() { throw new Error('cannot serialize') } })
  await assert.rejects(serialization.run(() => readCoreWorkspaceMyWork(serialization.ports, {})), /policy_denied/)
})

test('B15 summary/coverage is truthful and unsupported read-only selectors refuse', async () => {
  const f = fixture()
  f.graph.tasks[0].metadata = { ...f.graph.tasks[0].metadata, isSummaryTask: true, workflow: 'review', phase: 'review' }
  const response = await f.run(() => readCoreWorkspaceBrief(f.ports, {}))
  assert.equal(response.currentSummaryTask?.workflow?.workflow, 'review')
  assert.match(response.text, /partial/); assert.match(response.text, /not claim, delivery or backlog-exhaustion authority/)
  assert.deepEqual(response.coverage.continuation, { state: 'absent', source: 'core-owned-checkpoint', legacyIncluded: false })
  assert.match(response.text, /Continuation is absent \(core-owned checkpoint only; legacy checkpoint not included\)/)
  await assert.rejects(f.run(() => readCoreWorkspaceBrief(f.ports, { cursor: 'full' })), /scope_denied/)
  await assert.rejects(f.run(() => readCoreAgentBrief(f.ports, { acknowledgeCursor: 'old' })), /scope_denied/)
})

function present(continuation: CoreBriefContinuation): Exclude<CoreBriefContinuation, { state: 'absent' }> {
  if (continuation.state === 'absent') throw new Error('expected a present continuation')
  return continuation
}
function ownCheckpoint(overrides: Partial<OwnedCoreCheckpoint> = {}, payload: Partial<OwnedCoreCheckpoint['payload']> = {}): OwnedCoreCheckpoint {
  return { recordId: 'record', workspaceId: 'workspace', namespace: 'work', agentId: 'own', originSessionId: 'session', trigger: 'pre_compact',
    payload: { activeTaskId: 'assigned', status: 'resume review', touchedFiles: ['src/a.ts'], nextSteps: ['finish'], openQuestions: [], ...payload },
    contentHash: 'hash', updatedAt: new Date().toISOString(), ...overrides }
}

test('K07 continuation is truthful: absent, available, and stale for prior session, age or a task outside the bounded graph', async () => {
  const f = fixture()
  const continuation = async (checkpoint: OwnedCoreCheckpoint | null) => {
    f.ports.readOwnedCheckpoint = async () => { f.calls.push('checkpoint'); return checkpoint }
    f.calls.length = 0
    const result = (await f.run(() => readCoreWorkspaceMyWork(f.ports, {}))).coverage.continuation
    const order = f.calls.filter(call => call === 'checkpoint' || call === 'context')
    assert.deepEqual(order, ['checkpoint', 'context'], 'one checkpoint read precedes Q4 context, the last asynchronous read')
    return result
  }
  assert.deepEqual(await continuation(null), { state: 'absent', source: 'core-owned-checkpoint', legacyIncluded: false })
  const fresh = present(await continuation(ownCheckpoint()))
  assert.equal(fresh.state, 'available')
  assert.equal(fresh.checkpointId, 'record'); assert.equal(fresh.sessionCorrelation, 'current_runtime_session'); assert.deepEqual(fresh.warnings, [])
  assert.equal(fresh.legacyIncluded, false); assert.deepEqual(fresh.checkpoint.nextSteps, ['finish']); assert.match(fresh.instruction, /never identity or claim authority/)
  assert.equal(Object.hasOwn(fresh, 'lifecycle'), false); assert.equal(Object.hasOwn(fresh, 'ref'), false)
  const prior = present(await continuation(ownCheckpoint({ originSessionId: 'earlier-session' })))
  assert.equal(prior.state, 'stale'); assert.equal(prior.sessionCorrelation, 'prior_runtime_session'); assert.deepEqual(prior.warnings, ['checkpoint_from_prior_runtime_session'])
  const old = present(await continuation(ownCheckpoint({ updatedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() })))
  assert.equal(old.state, 'stale'); assert.deepEqual(old.warnings, ['checkpoint_age_requires_reconciliation'])
  const missing = present(await continuation(ownCheckpoint({}, { activeTaskId: 'not-in-graph' })))
  assert.deepEqual(missing.warnings, ['active_task_not_in_bounded_graph'])
})

test('K08/K09 all three readers show only the caller\'s own continuation; a foreign checkpoint refuses the whole view', async () => {
  const f = fixture()
  f.ports.readOwnedCheckpoint = async () => ownCheckpoint()
  for (const read of [readCoreWorkspaceMyWork, readCoreWorkspaceBrief, readCoreAgentBrief]) {
    const result = await f.run(() => read(f.ports, {}))
    const continuation = present(result.coverage.continuation)
    assert.equal(continuation.checkpointId, 'record'); assert.equal(continuation.state, 'available')
  }
  await assert.rejects(f.run(() => readCoreAgentBrief(f.ports, { agentId: 'peer' })), /scope_denied/)
  for (const foreign of [{ workspaceId: 'other' }, { namespace: 'global' }, { agentId: 'peer' }]) {
    f.ports.readOwnedCheckpoint = async () => ownCheckpoint(foreign)
    await assert.rejects(f.run(() => readCoreWorkspaceMyWork(f.ports, {})), /scope_denied/)
  }
  f.ports.readOwnedCheckpoint = async () => { throw new Error('checkpoint reader failure') }
  await assert.rejects(f.run(() => readCoreWorkspaceMyWork(f.ports, {})), /checkpoint reader failure/)
})
