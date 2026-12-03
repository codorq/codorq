import test from 'node:test'
import assert from 'node:assert/strict'
import { assertDeclaredReleaseScope, taskReleaseScope, taskReleaseScopeAsync } from '../src/core/release-scope.js'
import { buildIntegrationQueue, integrationQueueReasons, releaseRunway } from '../src/core/integration-queue.js'
import { applyDeliveryWrite, assertDeliveryKeyWrites } from '../src/core/delivery-guards.js'
import type { ReleaseRecord } from '../src/core/releases.js'
import type { TaskGraph, TaskGraphNode } from '../src/core/task-record-types.js'

const commit = 'a'.repeat(40)
const at = '2026-10-31T12:00:00Z'
const now = Date.parse(at)
function task(id: string, overrides: Partial<TaskGraphNode> = {}): TaskGraphNode {
  return { id, title: id, listId: 'work::workspace-flow', status: 'tested', priority: 1, complexity: 2,
    createdAt: at, updatedAt: at, dependsOn: [], blockedBy: [], isReady: true,
    metadata: { completionPolicy: 'git', evidence: { commit }, assignedAgentId: `owner-${id}`,
      acceptedCandidate: { commit, qaResultId: `qa-${id}`, acceptedAt: at } }, ...overrides }
}
const release = (id: string, state: ReleaseRecord['state'], executionMode: ReleaseRecord['executionMode']): ReleaseRecord => ({
  id, name: id, workspaceId: 'flow', rank: 1, revision: 1, state, executionMode, createdAt: at, updatedAt: at
})
const graph = (tasks: TaskGraphNode[], dependencies: TaskGraph['dependencies'] = []): TaskGraph => ({ list: null, tasks, dependencies })

test('mutation scope reads only its bounded parent chain and one release policy, with cycles explicit', async () => {
  const root = task('root', { releaseId: '1.0', metadata: {} })
  const parent = task('parent', { metadata: { parentTaskId: root.id } })
  const child = task('child', { metadata: { parentTaskId: parent.id } })
  const records = new Map([root, parent].map(row => [row.id, row]))
  const reads: string[] = []
  const policies: string[] = []
  const scope = await taskReleaseScopeAsync(child, async id => { reads.push(id); return records.get(id) ?? null },
    async id => { policies.push(id); return 'selective' })
  assert.deepEqual(reads, ['parent', 'root'])
  assert.deepEqual(policies, ['1.0'])
  assert.equal(scope.rootTaskId, root.id)
  assert.equal(scope.releaseGate?.eligible, false)
  root.metadata = { parentTaskId: parent.id }
  const cyclic = await taskReleaseScopeAsync(child, async id => records.get(id) ?? null,
    async () => { throw new Error('A cyclic scope must not read policy') })
  assert.equal(cyclic.unresolvable, 'cycle')
})

test('declared active release cannot be silently discarded by a Backlog parent', () => {
  const input = { taskId: 'child', rootTaskId: 'backlog-root', releaseId: null, activeReleaseIds: ['0.5'], requireIntent: true }
  assert.throws(() => assertDeclaredReleaseScope({ ...input, requestedReleaseId: '0.5' }), /scope_mismatch/)
  assert.throws(() => assertDeclaredReleaseScope(input), /scope_mismatch/)
  assert.doesNotThrow(() => assertDeclaredReleaseScope({ ...input, intent: { releaseId: null, reason: 'Intentional consolidation Backlog.' } }))
  assert.throws(() => assertDeclaredReleaseScope({ ...input, intent: { releaseId: '0.5', reason: 'Wrong parent.' } }), /scope_mismatch/)
  assert.doesNotThrow(() => assertDeclaredReleaseScope({ ...input, releaseId: '1.0', requestedReleaseId: '1.0' }))
})

test('receipt resolves the membership root and preserves selective/hold gates, including inherited Backlog null', () => {
  const parent = task('parent', { releaseId: null, status: 'draft', metadata: {} })
  const child = task('child', { releaseId: 'stale', status: 'ready', metadata: { parentTaskId: parent.id } })
  assert.deepEqual(taskReleaseScope(child, graph([parent, child])).releaseId, null)
  assert.equal(taskReleaseScope(child, graph([parent, child])).rootTaskId, parent.id)
  assert.equal(taskReleaseScope(child, graph([parent, child])).membership, 'Backlog')
  const future = task('future', { releaseId: '1.0', status: 'ready' })
  const g: TaskGraph = { ...graph([future]), releasesById: { '1.0': release('1.0', 'planned', 'selective') } }
  assert.equal(taskReleaseScope(future, g).releaseGate?.eligible, false)
  assert.equal(taskReleaseScope({ ...future, releaseExecution: 'allow_early' }, g).releaseGate?.eligible, true)
  assert.equal(taskReleaseScope({ ...future, releaseExecution: 'hold' }, g).releaseGate?.eligible, false)
})

test('accepted queue does not invent an owner from source authorship or accept a mismatched candidate', () => {
  const unowned = task('unowned')
  delete unowned.metadata!.assignedAgentId
  unowned.metadata!.lastImplementerAgentId = 'historical-author'
  const mismatch = task('mismatch')
  mismatch.metadata!.acceptedCandidate = { commit: 'b'.repeat(40), qaResultId: 'old-qa', acceptedAt: at }
  const q = buildIntegrationQueue(graph([unowned, mismatch]), { nowMs: now })
  assert.equal(q.rows.find(row => row.taskId === 'unowned')?.blocker, 'integration_owner_missing')
  assert.equal(q.rows.find(row => row.taskId === 'mismatch')?.blocker, 'missing_current_qa_acceptance')
  assert.equal(q.nextTaskId, undefined)
})

test('existing held lane serializes the accepted queue without stopping unrelated authorized development', () => {
  const active = task('active')
  active.metadata!.integrationLane = { holderAgentId: 'owner-active', claimedAt: at, candidateCommit: commit }
  const next = task('next', { priority: 0 })
  const dev = task('other-development', { status: 'in_progress', metadata: { assignedAgentId: 'other-dev' } })
  const g = graph([next, dev, active])
  const before = JSON.stringify(g)
  const q = buildIntegrationQueue(g, { nowMs: now })
  assert.deepEqual(q.activeTaskIds, ['active'])
  assert.equal(q.nextWaitingTaskId, 'next')
  assert.equal(q.nextTaskId, undefined)
  assert.match(q.rows.find(row => row.taskId === 'next')?.blocker ?? '', /Serial integration lane/)
  assert.equal(JSON.stringify(g), before)
})

test('next accepted candidate uses existing priority/unblocking order and preserves task holds and occupied owners', () => {
  const leaf = task('leaf')
  const blocker = task('blocker')
  const child = task('child', { status: 'blocked', metadata: {}, blockedBy: ['blocker'] })
  const held = task('held', { priority: 0, releaseExecution: 'hold' })
  const busy = task('busy', { priority: 0 })
  const active = task('working', { status: 'in_progress', metadata: { assignedAgentId: 'owner-busy' } })
  const g = graph([leaf, held, child, active, busy, blocker], [{ taskId: 'child', dependsOnTaskId: 'blocker', depType: 'blocks', createdAt: at }])
  const q = buildIntegrationQueue(g, { nowMs: now })
  assert.equal(q.nextTaskId, 'blocker')
  assert.equal(q.rows.find(row => row.taskId === 'held')?.blocker, 'release_or_task_hold')
  assert.equal(q.rows.find(row => row.taskId === 'busy')?.blocker, 'integration_owner_occupied')
})

test('delivery progress is runtime-owned and changes only for semantic progress, not notes or heartbeat', () => {
  const t = task('candidate')
  t.metadata!.deliveryProgress = { at }
  const notes = { ...t.metadata, handoff: 'A new note', execution: { lastActivityAt: '2026-10-31T12:01:00Z' } }
  const write = (nextMetadata: Record<string, unknown>) => applyDeliveryWrite({ taskId: t.id, currentStatus: 'tested', nextStatus: 'tested',
    currentMetadata: t.metadata, explicitMetadata: undefined, nextMetadata, actor: { id: 'lead', roles: ['lead'], isLead: true }, facts: {}, now: '2026-10-31T12:01:00Z' })
  assert.deepEqual(write(notes).metadata?.deliveryProgress, { at })
  assert.deepEqual(write({ ...notes, integrationOwnerAgentId: 'replacement' }).metadata?.deliveryProgress, { at: '2026-10-31T12:01:00Z' })
  assert.throws(() => assertDeliveryKeyWrites({ taskId: t.id, currentMetadata: t.metadata,
    explicitMetadata: { deliveryProgress: { at: 'forged' } }, actor: { id: 'lead', roles: ['lead'], isLead: true } }), /deliveryProgress/)
})

test('integration warning cause stays coalesced through time/churn and re-arms after recorded progress', () => {
  const t = task('candidate')
  const g = graph([t])
  const opts = { nowMs: now + 120_000, workspaceMetadata: { inProgressEvidenceWindowMs: 90_000 } }
  const first = integrationQueueReasons(buildIntegrationQueue(g, opts))
  assert.equal(first.length, 1)
  t.updatedAt = '2026-10-31T12:04:00Z'
  t.metadata!.handoff = 'Unrelated narration'
  assert.deepEqual(integrationQueueReasons(buildIntegrationQueue(g, { ...opts, nowMs: now + 300_000 })), first)
  t.metadata!.deliveryProgress = { at: '2026-10-31T12:04:00Z' }
  assert.deepEqual(integrationQueueReasons(buildIntegrationQueue(g, { ...opts, nowMs: now + 241_000 })), [])
  const later = integrationQueueReasons(buildIntegrationQueue(g, { ...opts, nowMs: now + 400_000 }))
  assert.equal(later.length, 1)
  assert.notDeepEqual(later, first)
})

test('active-release runway retains Backlog and future scope instead of silently moving tasks', () => {
  const active = task('active', { releaseId: '0.5', status: 'in_progress' })
  const future = task('future', { releaseId: '1.0', status: 'ready', releaseExecutionMode: 'selective' })
  const backlog = task('backlog', { releaseId: null, status: 'ready' })
  const g: TaskGraph = { ...graph([active, future, backlog]), releases: [release('0.5', 'active', 'open')] }
  const summary = releaseRunway(g)
  assert.equal(summary.scopes.find(scope => scope.releaseId === null)?.readyBeforeActorGates, 1)
  assert.equal(summary.scopes.find(scope => scope.releaseId === '1.0')?.readyBeforeActorGates, 0)
  assert.equal(summary.scopes.find(scope => scope.releaseId === '0.5')?.active, 1)
})

test('bounded queue retains the selected next candidate beyond higher-priority held rows', () => {
  const held = Array.from({ length: 30 }, (_, i) => task(`held-${i}`, { priority: 0, releaseExecution: 'hold' }))
  const next = task('next', { priority: 1 })
  const q = buildIntegrationQueue(graph([...held, next]), { nowMs: now })
  assert.equal(q.total, 31)
  assert.equal(q.rows.length, 25)
  assert.equal(q.truncated, true)
  assert.equal(q.nextTaskId, next.id)
  assert.ok(q.rows.some(row => row.taskId === next.id))
})
