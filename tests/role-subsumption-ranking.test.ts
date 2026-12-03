import test from 'node:test'
import assert from 'node:assert/strict'
import { roleSatisfies, roleMatchSpecificity, requiredRolesSpecificity, type AgentRole } from '../src/agents.js'
import { selectRoleReadyWakeCandidate } from '../src/core/scheduler-wake.js'
import { filterPairsBySpecialisationDominance } from '../src/core/dispatcher/select.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

/**
 * Task 87c39fef, operator ruling 2026-08-13: subsumption for ELIGIBILITY,
 * specialisation for RANKING. A `dev` agent is eligible for docs_dev and
 * maintenance_dev work — a specialised task must degrade to a generalist instead
 * of stalling silently (task 48bb751e sat ready for a day while six dev-capable
 * agents idled) — but is ranked below any live agent holding the specialised
 * role, so cheap upkeep still lands on the cheap specialist whenever one exists.
 */

// ---------------------------------------------------------------------------
// Eligibility: roleSatisfies
// ---------------------------------------------------------------------------

test('dev satisfies every *_dev specialisation, and only those', () => {
  const devOnly: AgentRole[] = ['dev']
  assert.equal(roleSatisfies('frontend_dev', devOnly), true, 'pre-existing umbrella must not narrow')
  assert.equal(roleSatisfies('backend_dev', devOnly), true, 'pre-existing umbrella must not narrow')
  assert.equal(roleSatisfies('docs_dev', devOnly), true, 'dev must be eligible for docs work')
  assert.equal(roleSatisfies('maintenance_dev', devOnly), true, 'dev must be eligible for maintenance work')
  assert.equal(roleSatisfies('reviewer', devOnly), false)
  assert.equal(roleSatisfies('qa', devOnly), false)
  assert.equal(roleSatisfies('lead', devOnly), false)
})

test('specialists stay orthogonal to each other and do not satisfy dev', () => {
  assert.equal(roleSatisfies('maintenance_dev', ['docs_dev']), false)
  assert.equal(roleSatisfies('docs_dev', ['maintenance_dev']), false)
  assert.equal(roleSatisfies('frontend_dev', ['backend_dev']), false)
  assert.equal(roleSatisfies('backend_dev', ['docs_dev']), false)
  assert.equal(roleSatisfies('dev', ['maintenance_dev']), false, 'a specialist is not a generalist')
  assert.equal(roleSatisfies('dev', ['docs_dev', 'frontend_dev', 'backend_dev', 'maintenance_dev']), false)
})

// ---------------------------------------------------------------------------
// Ranking primitive: specificity
// ---------------------------------------------------------------------------

test('roleMatchSpecificity ranks exact role above the dev umbrella above ineligible', () => {
  assert.equal(roleMatchSpecificity('maintenance_dev', ['maintenance_dev']), 2)
  assert.equal(roleMatchSpecificity('maintenance_dev', ['dev']), 1)
  assert.equal(roleMatchSpecificity('maintenance_dev', ['docs_dev']), 0)
  assert.equal(requiredRolesSpecificity(['dev'], []), 2, 'no required roles is ranking-neutral')
  assert.equal(requiredRolesSpecificity(['dev', 'maintenance_dev'], ['maintenance_dev']), 2)
})

// ---------------------------------------------------------------------------
// Ranking in the scheduler wake candidate selection, both directions
// ---------------------------------------------------------------------------

function wakeAgent(id: string, roles: AgentRole[], registeredAt: string) {
  return {
    id,
    agentInstanceId: id,
    workspaceId: 'ws-rank',
    family: 'claude',
    displayName: id,
    logicalName: id,
    operatorLabel: id,
    roles,
    status: 'active',
    isLead: false,
    leadState: null,
    registeredAt,
    lastHeartbeatAt: new Date().toISOString(),
    isLive: true,
    metadata: { nonTerminal: true }
  } as any
}

function wakeTask(requiredRoles: AgentRole[]) {
  return {
    id: 'task-rank-1',
    status: 'ready',
    priority: 2,
    complexity: 1,
    metadata: { requiredRoles, acceptanceCriteria: ['a'], testPlan: ['b'] }
  } as any
}

const EMPTY_GRAPH = { tasks: [], dependencies: [] } as any

test('wake candidate selection prefers a live specialist over a generalist for specialised work', () => {
  const specialist = wakeAgent('maint-1', ['maintenance_dev'], '2026-08-13T02:00:00.000Z')
  // The generalist registered earlier AND carries a higher routing score, so on the
  // unfixed comparator it wins; only the specificity key can flip this.
  const generalist = wakeAgent('dev-1', ['dev'], '2026-08-13T01:00:00.000Z')
  const selected = selectRoleReadyWakeCandidate({
    task: wakeTask(['maintenance_dev']),
    graph: EMPTY_GRAPH,
    workspace: null,
    bindings: [],
    agents: [generalist, specialist],
    agentRoutingScores: new Map([[generalist.id, 4], [specialist.id, 1]]),
    occupiedAgentIds: new Set()
  })
  assert.ok(selected)
  assert.equal(selected!.agent.id, specialist.id, 'the live specialist must outrank the generalist')
})

test('wake candidate selection falls back to the generalist when no specialist is live', () => {
  const generalist = wakeAgent('dev-1', ['dev'], '2026-08-13T01:00:00.000Z')
  const selected = selectRoleReadyWakeCandidate({
    task: wakeTask(['maintenance_dev']),
    graph: EMPTY_GRAPH,
    workspace: null,
    bindings: [],
    agents: [generalist],
    agentRoutingScores: new Map([[generalist.id, 4]]),
    occupiedAgentIds: new Set()
  })
  assert.ok(selected, 'specialised work must degrade to the generalist, not stall')
  assert.equal(selected!.agent.id, generalist.id)
})

// ---------------------------------------------------------------------------
// Ranking in the dispatcher candidate pool
// ---------------------------------------------------------------------------

function scoredPair(taskId: string, requiredRoles: AgentRole[], agentId: string, roles: AgentRole[], fit: number) {
  return {
    task: { id: taskId, requiredRoles } as any,
    agent: { id: agentId, roles } as any,
    fit,
    breakdown: {} as any
  }
}

test('dispatcher dominance filter drops umbrella generalists while an exact-role candidate survives', () => {
  const pairs = [
    scoredPair('t1', ['maintenance_dev'], 'dev-1', ['dev'], 0.9),
    scoredPair('t1', ['maintenance_dev'], 'maint-1', ['maintenance_dev'], 0.4),
    scoredPair('t2', ['maintenance_dev'], 'dev-1', ['dev'], 0.9)
  ]
  const kept = filterPairsBySpecialisationDominance(pairs as any)
  const byTask = (id: string) => kept.filter((pair: any) => pair.task.id === id).map((pair: any) => pair.agent.id)
  assert.deepEqual(byTask('t1'), ['maint-1'], 'the higher-fit generalist must not shadow the specialist')
  assert.deepEqual(byTask('t2'), ['dev-1'], 'a task with no specialist candidate keeps its generalist')
})

// ---------------------------------------------------------------------------
// The live symptom (AC5): a maintenance_dev task is offered in suggestedPairings
// ---------------------------------------------------------------------------

const SHORT_TTL = 5_000

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    agentHeartbeatTtlMs: SHORT_TTL
  } as any)
  return { db, service }
}

test('a ready maintenance_dev task is offered to an idle dev agent when no specialist is live', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-rank-pairing'
    service.upsertWorkspace({ id: wsId, title: 'Rank Pairing', paths: ['/tmp/ws-rank-pairing'] })
    const generalist = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'rank-dev-live', metadata: { nonTerminal: true }
    })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Retire superseded branches',
      status: 'ready',
      priority: 2,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['maintenance_dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const report = await service.workspaceIdleReport(wsId)
    const offer = report.suggestedPairings.find((pairing) => pairing.taskId === task.id)
    assert.ok(offer, 'the exact 48bb751e shape: specialised ready work must not be invisible to idle dev agents')
    assert.equal(offer!.agentId, generalist.id)
  } finally {
    await db.close()
  }
})

test('with a live specialist idle, the maintenance_dev task is offered to the specialist, not the generalist', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-rank-specialist'
    service.upsertWorkspace({ id: wsId, title: 'Rank Specialist', paths: ['/tmp/ws-rank-specialist'] })
    const generalist = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'rank2-dev-live', metadata: { nonTerminal: true }
    })
    const specialist = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['maintenance_dev'], sessionId: 'rank2-maint-live', metadata: { nonTerminal: true }
    })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Changelog hygiene sweep',
      status: 'ready',
      priority: 2,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['maintenance_dev'],
        acceptanceCriteria: ['a'],
        testPlan: ['b']
      }
    })

    const report = await service.workspaceIdleReport(wsId)
    const offers = report.suggestedPairings.filter((pairing) => pairing.taskId === task.id)
    assert.ok(offers.length > 0, 'the task must be offered')
    assert.ok(offers.every((pairing) => pairing.agentId === specialist.id), 'only the specialist may be offered specialised work while one is idle')
    assert.ok(!offers.some((pairing) => pairing.agentId === generalist.id), 'the generalist must be ranked out while the specialist is live')
  } finally {
    await db.close()
  }
})
