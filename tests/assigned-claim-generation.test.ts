process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService, type TaskRecord } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semantic: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
  minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const timeoutMs = 120_000
const past = '2000-01-01T00:00:00.000Z'

async function setup(suffix: string) {
  const db = await createTestMemoryDb()
  const calls: string[][] = []
  const service = new MemoryService(db, {
    namespace: 'work', policy: 'default', sensitivity: 'private', redactSensitive: false,
    semantic, wakeAssignedNotClaimedTimeoutMs: timeoutMs,
    tmuxRunner: (args) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  const workspaceId = `ws-claim-generation-${suffix}`
  const listId = `work::workspace-${workspaceId}`
  service.upsertWorkspace({ id: workspaceId, title: 'Claim generation', paths: [`/tmp/${workspaceId}`] })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
  const createTask = () => service.createTask({
    listId, title: 'Assigned follow-up', status: 'ready', actorAgent: 'human',
    metadata: { workspaceId, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
  const read = (id: string) => service.getTaskByIdAsync(id)
  // Seed only this isolated fixture database, reproducing retained production bookkeeping.
  const seed = async (id: string, patch: Record<string, unknown>) => {
    const current = await read(id)
    assert.ok(current)
    db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify({ ...current.metadata, ...patch }), id)
  }
  const expire = async (task: TaskRecord, state = 'tracking') => {
    const current = await read(task.id)
    const routing = current?.metadata?.routing as Record<string, unknown> | undefined
    await seed(task.id, {
      assignedClaim: {
        agentId: dev.id, status: task.status, state,
        observedAt: claim(current).observedAt || routing?.assignedAt || past,
        deadlineAt: past, retries: 1, lastActionAt: null
      }
    })
  }
  const sweep = () => (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(workspaceId)
  const route = () => (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
  const addFinding = (taskId: string, title = 'Correction needed') => service.createReviewFinding({
    workspaceId, taskId, authorAgentId: reviewer.id, severity: 'medium', category: 'bug', title, detail: title
  })
  return { db, service, calls, workspaceId, dev, reviewer, createTask, read, seed, expire, sweep, route, addFinding }
}

function claim(task: TaskRecord | null): Record<string, unknown> {
  return (task?.metadata?.assignedClaim || {}) as Record<string, unknown>
}

function assertFresh(task: TaskRecord | null, agentId: string, since: number) {
  assert.equal(task?.metadata?.assignedAgentId, agentId)
  assert.equal(claim(task).state, 'tracking')
  assert.equal(claim(task).retries, 0)
  assert.ok(Date.parse(String(claim(task).deadlineAt)) >= since + timeoutMs)
}

test('finding reroute after retirement gives the same agent and status fresh grace and permits claiming', async () => {
  const f = await setup('retired-finding')
  try {
    const task = f.createTask()
    f.addFinding(task.id)
    await f.route()
    const first = await f.read(task.id)
    assert.equal(first?.status, 'changes_required')
    await f.expire(first!)
    await f.sweep()
    const retired = await f.read(task.id)
    assert.equal(retired?.metadata?.assignedAgentId, undefined)
    assert.equal(claim(retired).state, 'unassigned')

    const since = Date.now()
    await f.route()
    await f.sweep()
    const rerouted = await f.read(task.id)
    assert.equal(rerouted?.status, first?.status)
    assertFresh(rerouted, f.dev.id, since)
    await f.service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: f.dev.id })
    assert.equal((await f.read(task.id))?.status, 'in_progress')
    assert.equal(f.calls.some((args) => args[0] === 'paste-buffer'), false)
  } finally { await f.db.close() }
})

test('a new blocking finding generation retires an expired tracking deadline for the same actor and status', async () => {
  const f = await setup('new-finding')
  try {
    const task = f.createTask()
    f.addFinding(task.id)
    await f.route()
    const current = await f.read(task.id)
    await f.expire(current!)
    f.addFinding(task.id, 'Another blocker')
    const since = Date.now()
    await f.route()
    await f.sweep()
    assertFresh(await f.read(task.id), f.dev.id, since)
  } finally { await f.db.close() }
})

test('fresh scheduler assignment consumes retired claim state and retains bounded retry history', async () => {
  const f = await setup('scheduler-reroute')
  try {
    const task = f.createTask()
    await f.expire(task)
    await f.sweep()
    const retired = await f.read(task.id)
    assert.equal(retired?.metadata?.assignedAgentId, undefined)
    const history = retired?.metadata?.assignedNotClaimed
    const since = Date.now()
    await (f.service as any).assignTaskForIdleWakeAsync(f.workspaceId, retired, f.dev, 'fresh scheduler assignment')
    await f.sweep()
    const assigned = await f.read(task.id)
    assertFresh(assigned, f.dev.id, since)
    assert.deepEqual(assigned?.metadata?.assignedNotClaimed, history, 'fresh grace must not erase the retry loop breaker')
  } finally { await f.db.close() }
})

test('legacy same-agent same-status unassigned record cannot expire a newly pinned task', async () => {
  const f = await setup('legacy-state')
  try {
    const task = f.createTask()
    await f.expire(task, 'unassigned')
    const since = Date.now()
    await f.sweep()
    assertFresh(await f.read(task.id), f.dev.id, since)
  } finally { await f.db.close() }
})

test('unchanged assignment preserves its deadline across ticks and still times out', async () => {
  const f = await setup('unchanged')
  try {
    const task = f.createTask()
    await f.sweep()
    const tracking = await f.read(task.id)
    await f.seed(task.id, { implementationNotes: 'unrelated bookkeeping' })
    await f.route()
    await f.sweep()
    assert.deepEqual(claim(await f.read(task.id)), claim(tracking), 'ordinary ticks and metadata edits must not restart grace')
    await f.expire(tracking!)
    await f.sweep()
    assert.equal((await f.read(task.id))?.metadata?.assignedAgentId, undefined)
  } finally { await f.db.close() }
})

test('occupied owner retains queued follow-up without wakes and gets fresh grace when free', async () => {
  const f = await setup('occupied')
  try {
    const active = f.createTask()
    await f.service.updateTaskAsync({ id: active.id, status: 'in_progress', actorAgentId: f.dev.id })
    const followUp = f.createTask()
    await f.expire(followUp)
    await f.sweep()
    const waiting = await f.read(followUp.id)
    assert.equal(waiting?.metadata?.assignedAgentId, f.dev.id)
    assert.equal(claim(waiting).state, 'waiting_for_capacity')
    await f.sweep()
    assert.deepEqual(claim(await f.read(followUp.id)), claim(waiting), 'occupied ticks must not rewrite the waiting record')
    assert.equal((await f.read(active.id))?.status, 'in_progress')
    assert.equal(f.calls.some((args) => args[0] === 'paste-buffer'), false)

    await f.service.updateTaskAsync({ id: active.id, status: 'blocked', actorAgentId: f.dev.id, metadata: { blockedReason: 'fixture work ended' } })
    const since = Date.now()
    await f.sweep()
    assertFresh(await f.read(followUp.id), f.dev.id, since)
  } finally { await f.db.close() }
})

for (const changed of ['agent', 'status'] as const) {
  test(`changed ${changed} starts a fresh deadline`, async () => {
    const f = await setup(`changed-${changed}`)
    try {
      const task = f.createTask()
      await f.expire(task)
      const current = await f.read(task.id)
      await f.seed(task.id, { assignedClaim: { ...claim(current), ...(changed === 'agent' ? { agentId: f.reviewer.id } : { status: 'changes_required' }) } })
      const since = Date.now()
      await f.sweep()
      assertFresh(await f.read(task.id), f.dev.id, since)
    } finally { await f.db.close() }
  })
}


test('unchanged finding generation does not reset an expired deadline on routing sweeps', async () => {
  const f = await setup('idempotent-finding')
  try {
    const task = f.createTask()
    f.addFinding(task.id)
    await f.route()
    await f.sweep()
    const tracked = await f.read(task.id)
    await f.expire(tracked!)
    const expired = await f.read(task.id)
    await f.route()
    assert.deepEqual(claim(await f.read(task.id)), claim(expired))
    await f.sweep()
    assert.equal((await f.read(task.id))?.metadata?.assignedAgentId, undefined)
  } finally { await f.db.close() }
})

test('retained tracking from before a newer assignment is given fresh grace after upgrade', async () => {
  const f = await setup('legacy-generation')
  try {
    const task = f.createTask()
    await f.expire(task)
    await f.seed(task.id, { routing: { assignedAgentId: f.dev.id, assignedAt: new Date().toISOString() } })
    const since = Date.now()
    await f.sweep()
    assertFresh(await f.read(task.id), f.dev.id, since)
    const current = await f.read(task.id)
    await f.sweep()
    assert.deepEqual(claim(await f.read(task.id)), claim(current), 'new observation is stable on later ticks')
  } finally { await f.db.close() }
})
