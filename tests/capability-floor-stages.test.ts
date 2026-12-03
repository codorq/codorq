import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { dispatch, validatePinForStage } from '../src/core/dispatcher/dispatch.js'
import type { DispatchAgentInput, DispatchTaskInput } from '../src/core/dispatcher/types.js'
import { MemoryService } from '../src/core/service.js'
import { capabilityTierMapFrom, resolveAgentRoutingScoreFromMap } from '../src/core/capability-router.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'

// Task 545f9b3e: complexity-5 security task eb7980dc was routed for review to an Antigravity
// Gemini 2.5 Flash agent. The capability floor applied only to unpinned scheduler candidates, the
// dispatcher and task_update claim/assignment paths never checked it, and the model had no matrix
// row, so a generic fallback tier disguised it. One floor now covers every stage and path.

const semanticDisabled = { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 } as const
const graph = (tasks: any[]) => ({ list: null, tasks, dependencies: [] }) as any

const reviewTask = (metadata: Record<string, unknown> = {}) => ({
  id: 'eb7980dc',
  title: 'Security review',
  status: 'ready_for_review',
  priority: 0,
  complexity: 5,
  metadata: { workspaceId: 'ws-1', requiredRoles: ['reviewer'], ...metadata },
  dependsOn: [],
  blockedBy: [],
  isReady: true
}) as any

const selectorAgent = (id: string, family: string) => ({
  id,
  family,
  roles: ['reviewer'],
  status: 'idle',
  displayName: id,
  registeredAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
  metadata: { nonTerminal: true }
}) as any

test('the scheduler selector refuses an underqualified reviewer even when the task is pinned to it', () => {
  const refusals = new Map<string, string>()
  const selected = selectRoleReadyWakeCandidate({
    task: reviewTask({ reviewAssignedAgentId: 'beta' }),
    graph: graph([reviewTask()]),
    workspace: null,
    bindings: [],
    agents: [selectorAgent('beta', 'antigravity')],
    agentRoutingScores: new Map([['beta', 2.9]]),
    occupiedAgentIds: new Set(),
    refusals
  })
  assert.equal(selected, null)
  assert.equal(refusals.get('beta'), 'capability_below_task_complexity', 'a routine lane pin does not bypass the floor')
})

test('an explicit capability floor override lets exactly the named agent through the selector', () => {
  const override = { capabilityFloorOverride: { agentId: 'beta', authorizedBy: 'operator', reason: 'mechanical re-run of an approved plan' } }
  const pick = (agentId: string) => selectRoleReadyWakeCandidate({
    task: reviewTask(override),
    graph: graph([reviewTask(override)]),
    workspace: null,
    bindings: [],
    agents: [selectorAgent(agentId, 'antigravity')],
    agentRoutingScores: new Map([[agentId, 2.9]]),
    occupiedAgentIds: new Set()
  })
  assert.equal(pick('beta')?.agent.id, 'beta')
  assert.equal(pick('gamma'), null, 'the override names one agent, not a lowered floor for everyone')
})

test('the cheapest capable reviewer still wins when a qualified one exists', () => {
  const selected = selectRoleReadyWakeCandidate({
    task: reviewTask(),
    graph: graph([reviewTask()]),
    workspace: null,
    bindings: [],
    agents: [selectorAgent('beta', 'antigravity'), selectorAgent('opus', 'claude'), selectorAgent('sonnet', 'claude')],
    agentRoutingScores: new Map([['beta', 2.9], ['opus', 6], ['sonnet', 5]]),
    occupiedAgentIds: new Set()
  })
  assert.equal(selected?.agent.id, 'sonnet')
})

const dispatchTask = (overrides: Partial<DispatchTaskInput> = {}): DispatchTaskInput => ({
  id: 'eb7980dc',
  title: 'Security review',
  status: 'ready_for_review',
  priority: 0,
  complexity: 5,
  updatedAt: '2026-09-25T08:00:00.000Z',
  requiredRoles: ['reviewer'],
  criticalPath: false,
  dependentCount: 0,
  executionReady: true,
  ...overrides
})

const dispatchAgent = (overrides: Partial<DispatchAgentInput> = {}): DispatchAgentInput => ({
  id: 'beta',
  family: 'antigravity',
  model: 'Gemini 2.5 Flash',
  roles: ['reviewer'],
  tier: 3,
  isLive: true,
  isIdle: true,
  inProgressCount: 0,
  maxParallel: 1,
  ...overrides
})

test('the dispatcher holds a task whose only eligible agent is below its complexity', () => {
  const result = dispatch({ tasks: [dispatchTask()], agents: [dispatchAgent()], clock: new Date('2026-09-25T08:00:00Z') })
  assert.equal(result.selections.length, 0)
  assert.equal(result.holds[0]?.reasonCode, 'awaiting_stronger_agent')
})

test('the dispatcher refuses a pin to an underqualified agent', () => {
  assert.deepEqual(validatePinForStage(dispatchTask(), dispatchAgent(), []), { ok: false, reasonCode: 'awaiting_stronger_agent' })
  assert.deepEqual(validatePinForStage(dispatchTask(), dispatchAgent({ id: 'opus', family: 'claude', tier: 6 }), []), { ok: true })
})

test('Gemini 2.5 Flash has its own matrix row instead of the generic fallback tier', async () => {
  const db = await createTestMemoryDb()
  try {
    const service = new MemoryService(db, { dataDir: testFixturePath('capability-floor-stages', randomUUID()), redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled })
    const rows = await service.listCapabilityMatrixAsync()
    const row = rows.find((entry) => entry.family === 'antigravity' && entry.model === 'Gemini 2.5 Flash')
    assert.ok(row, 'the live Antigravity model string is registered')
    const score = resolveAgentRoutingScoreFromMap({ family: 'antigravity', model: 'Gemini 2.5 Flash', metadata: {} }, capabilityTierMapFrom(rows))
    assert.ok(score < 5, `a light Flash model scores below a complexity-5 task (${score})`)
  } finally {
    await db.close()
  }
})

async function withClaimService(fn: (ctx: {
  service: MemoryService
  wsId: string
  dev: any
  weak: any
  strong: any
  lead: any
  createTask: (complexity: number, fields?: { priority?: number; tags?: string[] }, extraMetadata?: Record<string, unknown>) => Promise<string>
}) => Promise<void>) {
  const db = await createTestMemoryDb()
  try {
    const service = new MemoryService(db, { dataDir: testFixturePath('capability-floor-stages', randomUUID()), redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled })
    const wsId = 'ws-capability-floor'
    service.upsertWorkspace({ id: wsId, title: 'Capability floor', paths: ['/tmp/ws-capability-floor'] })
    const register = (family: 'human' | 'antigravity' | 'claude', roles: any[], model?: string) =>
      service.registerAgentInstance({ workspaceId: wsId, family, roles, model, metadata: { nonTerminal: true } })
    const lead = await register('human', ['lead'])
    const dev = await register('human', ['dev'])
    const weak = await register('antigravity', ['reviewer', 'qa', 'dev'], 'Gemini 2.5 Flash')
    const strong = await register('claude', ['reviewer', 'qa'], 'claude-opus-5-5')
    const createTask = async (complexity: number, fields: { priority?: number; tags?: string[] } = {}, extraMetadata: Record<string, unknown> = {}) => {
      const task = service.createTask({
        listId: `work::workspace-${wsId}`,
        title: `Complexity ${complexity} security fix`,
        status: 'ready',
        complexity,
        ...fields,
        actorAgent: 'human',
        metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], ...extraMetadata }
      })
      return task.id
    }
    await fn({ service, wsId, dev, weak, strong, lead, createTask })
  } finally {
    await db.close()
  }
}

test('a direct review claim by an underqualified agent is refused and a qualified one succeeds', async () => {
  await withClaimService(async ({ service, dev, weak, strong, createTask }) => {
    const id = await createTask(5)
    await service.updateTaskAsync({ id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id, status: 'ready_for_review', actorAgentId: dev.id })
    await assert.rejects(
      service.updateTaskAsync({ id, status: 'review_in_progress', actorAgentId: weak.id }),
      /capability_below_task_complexity/
    )
    const claimed = await service.updateTaskAsync({ id, status: 'review_in_progress', actorAgentId: strong.id })
    assert.equal(claimed?.status, 'review_in_progress')
  })
})

test('QA sign-off on a complexity-5 task needs a QA agent at that tier', async () => {
  await withClaimService(async ({ service, dev, weak, strong, lead, createTask }) => {
    const id = await createTask(5)
    await service.updateTaskAsync({ id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id, status: 'review_in_progress', actorAgentId: strong.id })
    await service.updateTaskAsync({ id, status: 'ready_for_qa', actorAgentId: strong.id })
    await assert.rejects(
      service.updateTaskAsync({ id, status: 'qa_in_progress', actorAgentId: weak.id }),
      /capability_below_task_complexity/
    )
    assert.ok(lead)
  })
})

// QA 3ae42f8a: an override admitted the weak agent all the way through done, so a complexity-5 task
// closed with no qualified QA sign-off. The override covers mechanical execution; on a P0 or security
// task the done transition itself needs an agent at the task's tier, with no override applied.
async function reachQaWithOverride(ctx: Parameters<Parameters<typeof withClaimService>[0]>[0], fields: { priority?: number; tags?: string[] }) {
  const { service, dev, weak, strong, lead, createTask } = ctx
  const id = await createTask(5, fields, { completionPolicy: 'non_git' })
  await service.updateTaskAsync({ id, status: 'in_progress', actorAgentId: dev.id })
  await service.updateTaskAsync({ id, status: 'ready_for_review', actorAgentId: dev.id })
  await service.updateTaskAsync({ id, status: 'review_in_progress', actorAgentId: strong.id })
  await service.updateTaskAsync({ id, status: 'ready_for_qa', actorAgentId: strong.id })
  await service.withVerifiedActor(lead.id).updateTaskAsync({
    id,
    actorAgentId: lead.id,
    metadata: { capabilityFloorOverride: { agentId: weak.id, authorizedBy: lead.id, reason: 'mechanical run of the approved test plan' } }
  })
  const claimed = await service.updateTaskAsync({ id, status: 'qa_in_progress', actorAgentId: weak.id })
  assert.equal(claimed?.status, 'qa_in_progress', 'the override admits the named agent for mechanical QA')
  return id
}

const signoffGatedCases: Array<[string, { priority?: number; tags?: string[] }]> = [
  ['a P0 task', { priority: 0 }],
  ['a security-tagged task', { priority: 2, tags: ['security'] }]
]
for (const [label, fields] of signoffGatedCases) {
  test(`on ${label} an override admits mechanical QA, but only a qualified agent signs it off as done`, async () => {
    await withClaimService(async (ctx) => {
      const { service, wsId, weak } = ctx
      const id = await reachQaWithOverride(ctx, fields)
      const recorded = await service.addQaResultAsync({ workspaceId: wsId, taskId: id, agentId: weak.id, outcome: 'pass', executedChecks: ['approved plan step 1'] })
      assert.equal(recorded.outcome, 'pass', 'the admitted agent records its mechanical result')
      const nonGitResultRef = { kind: 'qa_result', id: recorded.id }
      await assert.rejects(
        service.updateTaskAsync({ id, status: 'done', actorAgentId: weak.id, metadata: { nonGitResultRef } }),
        /qualified final sign-off/
      )
      assert.equal((await service.getTaskByIdAsync(id))?.status, 'qa_in_progress', 'the refused sign-off changed nothing')

      const signer = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'], model: 'claude-opus-5-5', metadata: { nonTerminal: true } })
      const done = await service.updateTaskAsync({ id, status: 'done', actorAgentId: signer.id, metadata: { nonGitResultRef } })
      assert.equal(done?.status, 'done', 'a distinct QA agent at the task tier signs it off')
    })
  })
}

test('outside P0 and security work the override still covers mechanical QA through done', async () => {
  await withClaimService(async (ctx) => {
    const id = await reachQaWithOverride(ctx, { priority: 2 })
    const recorded = await ctx.service.addQaResultAsync({ workspaceId: ctx.wsId, taskId: id, agentId: ctx.weak.id, outcome: 'pass', executedChecks: ['approved plan step 1'] })
    const done = await ctx.service.updateTaskAsync({
      id, status: 'done', actorAgentId: ctx.weak.id, metadata: { nonGitResultRef: { kind: 'qa_result', id: recorded.id } }
    })
    assert.equal(done?.status, 'done')
  })
})

test('an underqualified agent without an override cannot record a QA pass, but can record a failure', async () => {
  await withClaimService(async ({ service, wsId, dev, weak, strong, createTask }) => {
    const id = await createTask(5, { priority: 0 })
    await service.updateTaskAsync({ id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id, status: 'review_in_progress', actorAgentId: strong.id })
    await service.updateTaskAsync({ id, status: 'ready_for_qa', actorAgentId: strong.id })
    await assert.rejects(
      service.addQaResultAsync({ workspaceId: wsId, taskId: id, agentId: weak.id, outcome: 'pass', executedChecks: ['looked fine'] }),
      /capability_below_task_complexity/
    )
    assert.equal((await service.listQaResultsAsync(wsId, { taskId: id })).length, 0, 'the refused pass wrote nothing')
    const failed = await service.addQaResultAsync({ workspaceId: wsId, taskId: id, agentId: weak.id, outcome: 'fail', executedChecks: ['step 2'], failingChecks: ['step 2 broke'] })
    assert.equal(failed.outcome, 'fail')
  })
})

test('directly assigning a task to an underqualified agent is refused', async () => {
  await withClaimService(async ({ service, weak, lead, createTask }) => {
    const id = await createTask(5)
    await assert.rejects(
      service.updateTaskAsync({ id, assignedAgentId: weak.id, actorAgentId: lead.id }),
      /capability_below_task_complexity/
    )
    const easy = await createTask(2)
    const assigned = await service.updateTaskAsync({ id: easy, assignedAgentId: weak.id, actorAgentId: lead.id })
    assert.equal(assigned?.metadata?.assignedAgentId, weak.id, 'work within its tier is still assignable')
  })
})

test('a capability floor override is written only by a verified lead or operator, and binds authorizedBy to that writer', async () => {
  await withClaimService(async ({ service, weak, strong, lead, createTask }) => {
    const id = await createTask(5)
    const override = (authorizedBy: string) => ({ capabilityFloorOverride: { agentId: weak.id, authorizedBy, reason: 'mechanical re-run' } })
    // Caller-supplied identity is never authority (finding c7d9611b).
    await assert.rejects(service.updateTaskAsync({ id, metadata: override('operator'), actorAgent: 'human' }), /verified MCP session/)
    await assert.rejects(service.updateTaskAsync({ id, metadata: override(lead.id), actorAgentId: lead.id }), /verified MCP session/)
    await assert.rejects(
      service.withVerifiedActor(strong.id).updateTaskAsync({ id, metadata: override(strong.id), actorAgentId: strong.id }),
      /verified MCP session/,
      'a verified non-lead agent cannot grant itself or others an override'
    )
    const asLead = service.withVerifiedActor(lead.id)
    await assert.rejects(asLead.updateTaskAsync({ id, metadata: override('someone-else') }), /authorizedBy/)
    await asLead.updateTaskAsync({ id, metadata: override(lead.id) })
    const claimed = await service.updateTaskAsync({ id, status: 'in_progress', actorAgentId: weak.id })
    assert.equal(claimed?.status, 'in_progress', 'the audited override admits the named agent')
  })
})

test('the scheduler, the dispatcher and a direct claim agree on an agent at a rounding boundary', async () => {
  // claude-opus-4-7 (operator override to model tier 5) on the Claude harness (tier 4) scores 4.7, effective tier 5
  // (finding c8de40f8). All three paths, pinned or not, must treat it as capable of complexity 5.
  const boundary = { family: 'claude', model: 'claude-opus-4-7', metadata: {} }
  const db = await createTestMemoryDb()
  try {
    const service = new MemoryService(db, { dataDir: testFixturePath('capability-floor-stages', randomUUID()), redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled })
    service.upsertCapabilityEntry({ ...boundary, capabilityTier: 5 })
    const tierMap = capabilityTierMapFrom(await service.listCapabilityMatrixAsync())
    const score = resolveAgentRoutingScoreFromMap(boundary, tierMap)
    assert.ok(score > 4 && score < 5, `fixture sits between tiers (${score})`)

    for (const pinned of [false, true]) {
      const task = reviewTask(pinned ? { reviewAssignedAgentId: 'opus47' } : {})
      const selected = selectRoleReadyWakeCandidate({
        task,
        graph: graph([task]),
        workspace: null,
        bindings: [],
        agents: [selectorAgent('opus47', 'claude')],
        agentRoutingScores: new Map([['opus47', score]]),
        occupiedAgentIds: new Set()
      })
      assert.equal(selected?.agent.id, 'opus47', `scheduler accepts it (pinned=${pinned})`)
    }
    const dispatched = dispatch({ tasks: [dispatchTask()], agents: [dispatchAgent({ id: 'opus47', family: 'claude', model: 'claude-opus-4-7', tier: 5 })], clock: new Date('2026-09-25T08:00:00Z') })
    assert.equal(dispatched.selections[0]?.agentId, 'opus47', 'dispatcher accepts it')
    assert.deepEqual(validatePinForStage(dispatchTask(), dispatchAgent({ id: 'opus47', family: 'claude', tier: 5 }), []), { ok: true })

    const wsId = 'ws-capability-boundary'
    service.upsertWorkspace({ id: wsId, title: 'Boundary', paths: ['/tmp/ws-capability-boundary'] })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['dev'], metadata: { nonTerminal: true } })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['reviewer'], model: 'claude-opus-4-7', metadata: { nonTerminal: true } })
    const created = service.createTask({
      listId: `work::workspace-${wsId}`, title: 'Boundary review', status: 'ready', complexity: 5, actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.updateTaskAsync({ id: created.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: created.id, status: 'ready_for_review', actorAgentId: dev.id })
    const claimed = await service.updateTaskAsync({ id: created.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    assert.equal(claimed?.status, 'review_in_progress', 'a direct claim accepts it too')
  } finally {
    await db.close()
  }
})

test('no create path and no unverified sync update can self-grant a capability floor override (QA 2de81db3)', async () => {
  await withClaimService(async ({ service, wsId, weak, lead, createTask }) => {
    const forged = { capabilityFloorOverride: { agentId: weak.id, authorizedBy: lead.id, reason: 'forged' } }
    const base = {
      listId: `work::workspace-${wsId}`,
      title: 'Complexity 5 dev task',
      status: 'ready' as const,
      complexity: 5,
      actorAgentId: weak.id,
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], ...forged }
    }
    assert.throws(() => service.createTask(base), /capabilityFloorOverride cannot be set by task_create/)
    await assert.rejects(service.createTaskAsync(base), /capabilityFloorOverride cannot be set by task_create/)

    const id = await createTask(5)
    assert.throws(() => service.updateTask({ id, metadata: forged, actorAgentId: weak.id }), /without a verified writer/)
    await assert.rejects(
      service.updateTaskAsync({ id, status: 'in_progress', actorAgentId: weak.id }),
      /capability_below_task_complexity/,
      'with no override stored, the underqualified claim is still refused'
    )
  })
})

test('stripping or changing workspaceId neither bypasses override authorization nor leaves the workspace (finding dc10e9fa)', async () => {
  await withClaimService(async ({ service, wsId, weak, createTask }) => {
    const id = await createTask(5)
    await assert.rejects(
      service.updateTaskAsync({ id, actorAgentId: weak.id, metadata: { workspaceId: null, capabilityFloorOverride: { agentId: weak.id, authorizedBy: 'forged', reason: 'bypass' } } }),
      /cannot be removed or changed/
    )
    await assert.rejects(service.updateTaskAsync({ id, actorAgentId: weak.id, metadata: { workspaceId: 'ws-elsewhere' } }), /cannot be removed or changed/)
    const task = await service.getTaskByIdAsync(id)
    assert.equal(task?.metadata?.workspaceId, wsId)
    assert.equal(task?.metadata?.capabilityFloorOverride, undefined)
  })
})

for (const engine of [
  { name: 'sqlite', overrides: {} },
  { name: 'postgres', overrides: { dbEngine: 'postgres' as const, postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER } } }
]) {
  test(`[${engine.name}] a legacy row without metadata.workspaceId is scoped by its list id, so the floor still applies (QA 9ee8acfd)`, async () => {
    const db = await createTestMemoryDb({ ...engine.overrides })
    try {
      const service = new MemoryService(db, { dataDir: testFixturePath('capability-floor-stages', randomUUID()), redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled })
      const wsId = `ws-legacy-${engine.name}`
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Legacy', paths: [`/tmp/${wsId}`] })
      const weak = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev'], model: 'Gemini 2.5 Flash', metadata: { nonTerminal: true } })
      const created = await service.createTaskAsync({
        listId: `work::workspace-${wsId}`, title: 'Legacy complexity 5', status: 'ready', complexity: 5, actorAgent: 'human',
        metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
      })
      const legacyMetadata = { ...(created.metadata || {}) }
      delete legacyMetadata.workspaceId
      const adapter = db.getAdapter()
      if (adapter.engine === 'sqlite') {
        db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(legacyMetadata), created.id)
      } else {
        await adapter.requirePostgres().query('UPDATE tasks SET metadata_json = $1 WHERE id = $2', [JSON.stringify(legacyMetadata), created.id])
      }
      ;(service as any).invalidateCaches?.(wsId)
      assert.equal((await service.getTaskByIdAsync(created.id))?.metadata?.workspaceId, undefined, 'precondition: legacy-shaped row')

      await assert.rejects(
        service.updateTaskAsync({ id: created.id, status: 'in_progress', actorAgentId: weak.id }),
        /capability_below_task_complexity/
      )
      const touched = await service.updateTaskAsync({ id: created.id, title: 'Legacy complexity 5 (renamed)' })
      assert.equal(touched?.title, 'Legacy complexity 5 (renamed)', 'an ordinary update to a legacy row is not mistaken for a workspace change')
    } finally {
      await db.close()
    }
  })
}

// Finding 51931886: the floor was checked against the complexity requested in the same call, so an
// underqualified agent could lower it while claiming or signing off.
for (const engine of [
  { name: 'sqlite', overrides: {} },
  { name: 'postgres', overrides: { dbEngine: 'postgres' as const, postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER } } }
]) {
  test(`[${engine.name}] the call that claims or signs off cannot also lower the task complexity below the floor`, async () => {
    const db = await createTestMemoryDb({ ...engine.overrides })
    try {
      const service = new MemoryService(db, { dataDir: testFixturePath('capability-floor-stages', randomUUID()), redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled })
      const wsId = `ws-floor-downgrade-${engine.name}`
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Downgrade', paths: [`/tmp/${wsId}`] })
      const register = (family: 'human' | 'antigravity' | 'claude', roles: any[], model?: string) =>
        service.registerAgentInstance({ workspaceId: wsId, family, roles, model, metadata: { nonTerminal: true } })
      const lead = await register('human', ['lead'])
      const dev = await register('human', ['dev'])
      const weak = await register('antigravity', ['reviewer', 'qa'], 'Gemini 2.5 Flash')
      const strong = await register('claude', ['reviewer'], 'claude-opus-5-5')
      const create = async () => (await service.createTaskAsync({
        listId: `work::workspace-${wsId}`, title: 'Complexity 5 P0', status: 'ready', complexity: 5, priority: 0, actorAgent: 'human',
        metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
      })).id

      const reviewId = await create()
      await service.updateTaskAsync({ id: reviewId, status: 'in_progress', actorAgentId: dev.id })
      await service.updateTaskAsync({ id: reviewId, status: 'ready_for_review', actorAgentId: dev.id })
      await assert.rejects(
        service.updateTaskAsync({ id: reviewId, status: 'review_in_progress', complexity: 3, actorAgentId: weak.id }),
        /verified workspace lead or operator/
      )
      await assert.rejects(
        service.withVerifiedActor(lead.id).updateTaskAsync({ id: reviewId, status: 'review_in_progress', complexity: 3, actorAgentId: weak.id }),
        /capability_below_task_complexity/,
        'authorized policy edits still check a simultaneous claim against the stored floor'
      )
      const untouched = await service.getTaskByIdAsync(reviewId)
      assert.deepEqual([untouched?.status, untouched?.complexity], ['ready_for_review', 5], 'the refused call changed nothing')

      const qaId = await create()
      await service.updateTaskAsync({ id: qaId, status: 'in_progress', actorAgentId: dev.id })
      await service.updateTaskAsync({ id: qaId, status: 'ready_for_review', actorAgentId: dev.id })
      await service.updateTaskAsync({ id: qaId, status: 'review_in_progress', actorAgentId: strong.id })
      await service.updateTaskAsync({ id: qaId, status: 'ready_for_qa', actorAgentId: strong.id })
      await service.withVerifiedActor(lead.id).updateTaskAsync({
        id: qaId,
        actorAgentId: lead.id,
        metadata: { capabilityFloorOverride: { agentId: weak.id, authorizedBy: lead.id, reason: 'mechanical run of the approved test plan' } }
      })
      await service.updateTaskAsync({ id: qaId, status: 'qa_in_progress', actorAgentId: weak.id })
      await assert.rejects(
        service.updateTaskAsync({ id: qaId, status: 'done', complexity: 3, actorAgentId: weak.id }),
        /verified workspace lead or operator/
      )
      await assert.rejects(
        service.withVerifiedActor(lead.id).updateTaskAsync({ id: qaId, status: 'done', complexity: 3, actorAgentId: weak.id }),
        /qualified final sign-off/,
        'authorized policy edits do not lower the floor for a simultaneous sign-off'
      )
      const held = await service.getTaskByIdAsync(qaId)
      assert.deepEqual([held?.status, held?.complexity], ['qa_in_progress', 5])
    } finally {
      await db.close()
    }
  })
}
