import test from 'node:test'
import assert from 'node:assert/strict'
import { routeOpenFindingToImplementationAsync, type FindingRoutingDeps } from '../src/core/finding-routing.js'
import { updateTaskAsync, type TasksCrudDeps } from '../src/core/tasks-crud.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'
import type { TaskRecord } from '../src/core/service.js'
import type { ReviewFindingRecord } from '../src/core/findings.js'
import { getTaskByIdAsync as getTaskSnapshotAsync } from '../src/core/tasks-service.js'

const now = new Date().toISOString()
function agent(id: string, overrides: Partial<AgentInstanceRecord> = {}): AgentInstanceRecord {
  return { id, workspaceId: 'ws', family: 'codex', roles: ['dev'], status: 'active', metadata: {}, displayName: id,
    registeredAt: now, updatedAt: now, lastHeartbeatAt: now, ...overrides } as AgentInstanceRecord
}
function task(): TaskRecord {
  return { id: 'task', listId: 'work::workspace-ws', title: 'Correction', status: 'changes_required', complexity: 5,
    priority: 1, createdAt: now, updatedAt: now, metadata: { workspaceId: 'ws', assignedAgentId: 'successor',
      lastImplementerAgentId: 'original', lastReviewerAgentId: 'reviewer', requiredRoles: ['dev'],
      assignmentRecoveredTo: 'successor', routing: { implementationRequiredRoles: ['dev'] } } } as TaskRecord
}
const finding = { id: 'finding', taskId: 'task', workspaceId: 'ws', authorAgentId: 'reviewer', title: 'Fix',
  detail: 'Fix the guard', status: 'open', severity: 'high', category: 'bug', createdAt: now, updatedAt: now } as ReviewFindingRecord
function routingFixture() {
  let current = task()
  let available = [agent('fallback'), agent('successor'), agent('original', { metadata: { paused: true } }), agent('reviewer')]
  const incapable = new Set<string>()
  let writes = 0, wakes = 0
  let afterWrite: (() => void) | undefined
  let inTransaction = false
  const db = {
    get inTransaction() { return inTransaction },
    transaction: (operation: () => unknown) => ({ immediate: () => {
      inTransaction = true
      try { const result = operation(); inTransaction = false; afterWrite?.(); return result } finally { inTransaction = false }
    } }),
    prepare: (sql: string) => sql.includes('SELECT CAST(finding_generation')
      ? { get: () => ({ generation: '1' }) }
      : { run: (status: TaskRecord['status'], metadata: string, updatedAt: string) => {
          writes++; current = { ...current, status, updatedAt, metadata: JSON.parse(metadata) }; return { changes: 1 }
        } }
  }
  const deps = {
    schedulerDisabled: false,
    namespace: 'work', getAdapter: () => ({ engine: 'sqlite', requireSqlite: () => db }),
    getWorkspaceById: () => null, getTaskById: () => current,
    listReviewFindings: () => [finding], insertTaskEventAsync: async () => {},
    invalidateCaches: () => {}, publishLiveEvent: () => {},
    isTaskReleaseEligibleForNewClaimAsync: async () => true,
    filterFixAgentsForTaskAsync: async (_task: TaskRecord, agents: AgentInstanceRecord[]) => agents.filter(a => !incapable.has(a.id)),
    getDispatchableAgentsAsync: async () => ({ dispatchable: available }),
    getTaskByIdAsync: async () => current,
    recordSchedulerWakeAsync: async () => {}, maybeEmitTaskAssignmentInstructionAsync: async () => {},
    maybeWakeAssignedAgentForTaskAsync: async () => { wakes++ }, upsertSessionAsync: async () => {},
    addMessageAsync: async () => {}, maybeWakeLeadForEventAsync: () => {}
  } as unknown as FindingRoutingDeps
  return { deps, get current() { return current }, set current(value: TaskRecord) { current = value },
    get available() { return available }, set available(value: AgentInstanceRecord[]) { available = value },
    incapable, get writes() { return writes }, get wakes() { return wakes }, set afterWrite(value: () => void) { afterWrite = value },
    sweep: async () => routeOpenFindingToImplementationAsync(deps, { workspaceId: 'ws', task: current, finding, dispatchableAgents: available }) }
}

test('lead successor survives repeated finding reconciliation without changing source actors', async () => {
  const f = routingFixture()
  for (let n = 0; n < 3; n++) await f.sweep()
  assert.equal(f.current.metadata?.assignedAgentId, 'successor')
  assert.equal(f.current.metadata?.lastImplementerAgentId, 'original')
  assert.equal(f.current.metadata?.lastReviewerAgentId, 'reviewer')
  assert.equal(f.writes, 1)
})
for (const reason of ['paused', 'foreign', 'role', 'tier']) {
  test(`unavailable explicit owner (${reason}) permits a valid fallback`, async () => {
    const f = routingFixture()
    f.available = f.available.map(a => a.id !== 'successor' ? a : reason === 'paused' ? { ...a, metadata: { paused: true } }
      : reason === 'foreign' ? { ...a, workspaceId: 'other' } : reason === 'role' ? { ...a, roles: ['qa'] } : a)
    if (reason === 'tier') f.incapable.add('successor')
    await f.sweep()
    assert.equal(f.current.metadata?.assignedAgentId, 'fallback')
  })
}
test('finding author cannot become its own fix agent when the owner disappears', async () => {
  const f = routingFixture(); f.available = [agent('reviewer'), agent('fallback')]
  await f.sweep(); assert.equal(f.current.metadata?.assignedAgentId, 'fallback')
})
test('a stale assignment intention cannot wake after a concurrent owner change', async () => {
  const f = routingFixture(); f.afterWrite = () => { f.current = { ...f.current, metadata: { ...f.current.metadata, assignedAgentId: 'other' } } }
  await f.sweep(); assert.equal(f.wakes, 0)
})
test('an owner that becomes unavailable after write is not woken', async () => {
  const f = routingFixture(); f.afterWrite = () => { f.available = [] }
  await f.sweep(); assert.equal(f.wakes, 0)
})

for (const engine of ['sqlite', 'postgres']) {
  test(`recovery checks capability before any ${engine} delegation or success`, async () => {
    const current = task(); current.metadata = { ...current.metadata, assignedAgentId: 'original' }
    let floorCalls = 0, writes = 0
    const lead = agent('lead', { roles: ['lead'], isLead: true })
    const deps = {
      options: { namespace: 'work' }, getTaskByIdAsync: async () => current,
      getAgentInstanceByIdAsync: async (id: string) => id === 'lead' ? lead : agent(id),
      getAdapter: () => { writes++; return { engine } },
      assertTaskCapabilityFloorAsync: async (input: { nextAssignedAgentId: string; taskComplexity: number; revalidateAssignedAgent: boolean }) => {
        floorCalls++; assert.equal(input.nextAssignedAgentId, 'successor'); assert.equal(input.taskComplexity, 5); assert.equal(input.revalidateAssignedAgent, true)
        throw new Error('capability_floor: tier4 below complexity5')
      }
    } as unknown as TasksCrudDeps
    await assert.rejects(updateTaskAsync(deps, { id: current.id, actorAgentId: 'lead', assignmentRecovery: { replacementAgentId: 'successor', reason: 'Original paused' } }), /capability_floor: tier4/)
    assert.equal(floorCalls, 1); assert.equal(writes, 0)
  })
}

function recoveryFixture() {
  let current = task()
  current.metadata = { ...current.metadata, assignedAgentId: 'original' }
  const agents = new Map([agent('lead', { roles: ['lead'], isLead: true }), agent('original', { status: 'expired' }), agent('successor')].map(a => [a.id, a]))
  let writes = 0
  const checks: string[] = []
  const pool = { query: async (sql: string, values: unknown[]) => {
    if (sql.includes('t.xmin::text')) return { rows: [{ ...current, metadataJson: JSON.stringify(current.metadata), rowVersion: '42', tags: null }], rowCount: 1 }
    if (sql.includes('SELECT')) {
      if (sql.includes('FROM tasks')) return { rows: [{ id: current.id, metadataJson: JSON.stringify(current.metadata) }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    }
    writes++; checks.push('write')
    current = { ...current, status: values[0] as TaskRecord['status'], metadata: JSON.parse(String(values[2])) }
    return { rowCount: 1, rows: [] }
  } }
  const adapter = { engine: 'postgres', requirePostgres: () => pool }
  const deps = {
    options: { namespace: 'work' },
    getTaskByIdAsync: async (id: string) => getTaskSnapshotAsync({ getAdapter: () => adapter } as any, id),
    getAgentInstanceByIdAsync: async (id: string) => agents.get(id) || null,
    assertTaskCapabilityFloorAsync: async () => { checks.push('capability'); return undefined },
    assertRecoveryReplacementDispatchableAsync: async () => { checks.push('dispatchability') },
    getAdapter: () => adapter,
    ensureTaskExecutabilityForStatus: () => {}, insertTaskEventAsync: async () => {}, invalidateCaches: () => {}, publishLiveEvent: () => {}
  } as unknown as TasksCrudDeps
  return { deps, agents, checks, get writes() { return writes }, get current() { return current },
    recover: () => updateTaskAsync(deps, { id: current.id, actorAgentId: 'lead', assignmentRecovery: { replacementAgentId: 'successor', reason: 'Original paused/exited' } }) }
}
test('eligible recovery validates both guards before a durable receipt and preserves source history', async () => {
  const f = recoveryFixture(); const recovered = await f.recover()
  assert.equal(recovered.metadata?.assignedAgentId, 'successor')
  assert.equal(recovered.metadata?.lastImplementerAgentId, 'original')
  assert.equal(recovered.metadata?.lastReviewerAgentId, 'reviewer')
  assert.deepEqual(f.checks, ['capability', 'dispatchability', 'write'])
  assert.equal(f.writes, 1)
})
for (const [reason, change, pattern] of [
  ['foreign workspace', { workspaceId: 'foreign' }, /not an active agent in workspace/],
  ['wrong role', { roles: ['qa'] }, /does not satisfy requiredRoles/],
  ['paused', { metadata: { paused: true } }, /replacement is paused/],
  ['expired', { status: 'expired' }, /not an active agent in workspace/]
] as const) {
  test(`recovery refuses ${reason} before a write`, async () => {
    const f = recoveryFixture(); Object.assign(f.agents.get('successor')!, change)
    await assert.rejects(f.recover(), pattern)
    assert.equal(f.writes, 0); assert.equal(f.current.metadata?.assignedAgentId, 'original')
  })
}
test('current family/presence refusal propagates before a successful recovery receipt', async () => {
  const f = recoveryFixture()
  f.deps.assertRecoveryReplacementDispatchableAsync = async () => { throw new Error('agent_family_disabled') }
  await assert.rejects(f.recover(), /agent_family_disabled/)
  assert.equal(f.writes, 0)
})
test('a non-lead cannot recover an assignment even when the successor has capacity', async () => {
  const f = recoveryFixture(); f.agents.set('lead', agent('lead'))
  await assert.rejects(f.recover(), /requires an authenticated lead actor/)
  assert.equal(f.writes, 0)
})
test('release/operator claim hold prevents routing writes and wakes', async () => {
  const f = routingFixture(); f.deps.isTaskReleaseEligibleForNewClaimAsync = async () => false
  await f.sweep(); assert.equal(f.writes, 0); assert.equal(f.wakes, 0)
})
test('a previously valid owner losing its tier is replaced on a later sweep', async () => {
  const f = routingFixture(); await f.sweep(); f.incapable.add('successor'); await f.sweep()
  assert.equal(f.current.metadata?.assignedAgentId, 'fallback')
  assert.equal(f.current.metadata?.lastReviewerAgentId, 'reviewer')
})

test('an eligible active correction claim survives repeated sweeps', async () => {
  const f = routingFixture(); await f.sweep()
  f.current = { ...f.current, status: 'in_progress' }
  await f.sweep(); await f.sweep()
  assert.equal(f.current.status, 'in_progress')
  assert.equal(f.current.metadata?.assignedAgentId, 'successor')
  assert.equal(f.writes, 1)
  f.incapable.add('successor'); await f.sweep()
  assert.equal(f.current.metadata?.assignedAgentId, 'fallback')
})
test('recovery revalidates capability even when explicitly selecting the same owner', async () => {
  const f = recoveryFixture()
  f.deps.assertTaskCapabilityFloorAsync = async input => {
    assert.equal(input.currentAssignedAgentId, 'original')
    assert.equal(input.nextAssignedAgentId, 'original')
    assert.equal(input.revalidateAssignedAgent, true)
    throw new Error('capability_floor: owner no longer qualifies')
  }
  f.agents.set('original', agent('original'))
  await assert.rejects(updateTaskAsync(f.deps, { id: f.current.id, actorAgentId: 'lead', assignmentRecovery: { replacementAgentId: 'original', reason: 'Revalidate stale owner' } }), /owner no longer qualifies/)
  assert.equal(f.writes, 0)
})
