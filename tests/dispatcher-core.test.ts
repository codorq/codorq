import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { scoreTaskAgentPair } from '../src/core/dispatcher/scoring.js'
import { applyFence } from '../src/core/dispatcher/fence.js'
import { selectAssignments } from '../src/core/dispatcher/select.js'
import { dispatch } from '../src/core/dispatcher/dispatch.js'
import type {
  DispatchTaskInput,
  DispatchAgentInput,
  ScoredPair,
} from '../src/core/dispatcher/types.js'
import {
  W_TIER_MATCH,
  W_PRIORITY,
  W_CRITICAL_PATH,
  W_UNBLOCK,
  W_AGE_BOOST,
  W_DIRECT_BOOST,
  W_FAMILY_BOOST,
  FENCE_THRESHOLD,
} from '../src/core/dispatcher/weights.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NOW = new Date('2026-05-31T19:00:00Z')

function makeTask(overrides: Partial<DispatchTaskInput> = {}): DispatchTaskInput {
  return {
    id: 'task-1',
    title: 'Test task',
    status: 'ready',
    priority: 2,
    complexity: 3,
    updatedAt: NOW.toISOString(),
    requiredRoles: ['dev'],
    criticalPath: false,
    dependentCount: 0,
    executionReady: true,
    ...overrides,
  }
}

function makeAgent(overrides: Partial<DispatchAgentInput> = {}): DispatchAgentInput {
  return {
    id: 'agent-1',
    family: 'codex',
    model: 'gpt-5',
    roles: ['dev'],
    tier: 4,
    isLive: true,
    isIdle: true,
    inProgressCount: 0,
    maxParallel: 1,
    ...overrides,
  }
}

function makePair(
  taskOverrides: Partial<DispatchTaskInput> = {},
  agentOverrides: Partial<DispatchAgentInput> = {}
): ScoredPair {
  const task = makeTask(taskOverrides)
  const agent = makeAgent(agentOverrides)
  const breakdown = scoreTaskAgentPair(task, agent, NOW)
  return { task, agent, fit: breakdown.fit, breakdown }
}

describe('dispatcher release gate', () => {
  it('holds a planning_only ready task before pin validation or scoring', () => {
    const result = dispatch({
      tasks: [makeTask({ releaseExecutionMode: 'planning_only', assignedAgentId: 'agent-1' })],
      agents: [makeAgent()],
      clock: NOW
    })
    assert.equal(result.selections.length, 0)
    assert.equal(result.holds.length, 1)
    assert.equal(result.holds[0].reasonCode, 'release_planning_only')
  })

  // The gate reads the stored execution mode, never the lifecycle state: a planned release that
  // the operator opened dispatches, and an active release parked in planning_only does not.
  it('dispatches a planned release that is open, and holds an active release that is planning_only', () => {
    const openPlanned = dispatch({
      tasks: [makeTask({ releaseState: 'planned', releaseExecutionMode: 'open' })],
      agents: [makeAgent()],
      clock: NOW
    })
    assert.equal(openPlanned.holds.length, 0)
    assert.equal(openPlanned.selections.length, 1)

    const parkedActive = dispatch({
      tasks: [makeTask({ releaseState: 'active', releaseExecutionMode: 'planning_only' })],
      agents: [makeAgent()],
      clock: NOW
    })
    assert.equal(parkedActive.selections.length, 0)
    assert.equal(parkedActive.holds[0].reasonCode, 'release_planning_only')
  })

  it('admits only allow_early under selective, and never a held task', () => {
    const optedIn = dispatch({
      tasks: [makeTask({ releaseExecutionMode: 'selective', releaseExecution: 'allow_early' })],
      agents: [makeAgent()],
      clock: NOW
    })
    assert.equal(optedIn.holds.length, 0)
    assert.equal(optedIn.selections.length, 1)

    const inherited = dispatch({
      tasks: [makeTask({ releaseExecutionMode: 'selective', releaseExecution: 'inherit' })],
      agents: [makeAgent()],
      clock: NOW
    })
    assert.equal(inherited.selections.length, 0)
    assert.equal(inherited.holds[0].reasonCode, 'release_selective_not_opted')

    const held = dispatch({
      tasks: [makeTask({ releaseExecutionMode: 'open', releaseExecution: 'hold' })],
      agents: [makeAgent()],
      clock: NOW
    })
    assert.equal(held.selections.length, 0)
    assert.equal(held.holds[0].reasonCode, 'release_task_held')
  })
})

// ---------------------------------------------------------------------------
// Scoring tests
// ---------------------------------------------------------------------------

describe('dispatcher scoring', () => {
  it('increasing priority strictly increases fit', () => {
    // P4 (lowest) → P0 (highest)
    let prev = -Infinity
    for (let p = 4; p >= 0; p--) {
      const task = makeTask({ priority: p })
      const agent = makeAgent()
      const { fit } = scoreTaskAgentPair(task, agent, NOW)
      assert.ok(fit > prev, `P${p} fit (${fit}) should be > prev (${prev})`)
      prev = fit
    }
  })

  it('criticalPath strictly increases fit', () => {
    const agent = makeAgent()
    const noCP = scoreTaskAgentPair(makeTask({ criticalPath: false }), agent, NOW)
    const withCP = scoreTaskAgentPair(makeTask({ criticalPath: true }), agent, NOW)
    assert.ok(withCP.fit > noCP.fit)
  })

  it('increasing dependentCount strictly increases fit (up to cap)', () => {
    const agent = makeAgent()
    const s0 = scoreTaskAgentPair(makeTask({ dependentCount: 0 }), agent, NOW)
    const s5 = scoreTaskAgentPair(makeTask({ dependentCount: 5 }), agent, NOW)
    const s10 = scoreTaskAgentPair(makeTask({ dependentCount: 10 }), agent, NOW)
    const s20 = scoreTaskAgentPair(makeTask({ dependentCount: 20 }), agent, NOW)
    assert.ok(s5.fit > s0.fit)
    assert.ok(s10.fit > s5.fit)
    // capped at 10
    assert.equal(s20.fit, s10.fit)
  })

  it('better tier match strictly increases fit', () => {
    // perfect match vs 2 tiers off
    const task = makeTask({ complexity: 3 })
    const perfectAgent = makeAgent({ tier: 3 })
    const offAgent = makeAgent({ tier: 5 })
    const perfect = scoreTaskAgentPair(task, perfectAgent, NOW)
    const off = scoreTaskAgentPair(task, offAgent, NOW)
    assert.ok(perfect.fit > off.fit)
  })

  it('directBoost dominates when assignedAgentId matches', () => {
    const task = makeTask({ assignedAgentId: 'agent-1' })
    const assigned = makeAgent({ id: 'agent-1' })
    const other = makeAgent({ id: 'agent-2' })
    const sAssigned = scoreTaskAgentPair(task, assigned, NOW)
    const sOther = scoreTaskAgentPair(task, other, NOW)
    assert.ok(sAssigned.fit > sOther.fit)
    assert.equal(sAssigned.directBoost, 1)
    assert.equal(sOther.directBoost, 0)
  })

  it('familyBoost applied when preferredFamily matches', () => {
    const task = makeTask({ preferredFamily: 'claude' })
    const match = makeAgent({ family: 'claude' })
    const noMatch = makeAgent({ family: 'codex' })
    const sMatch = scoreTaskAgentPair(task, match, NOW)
    const sNoMatch = scoreTaskAgentPair(task, noMatch, NOW)
    assert.ok(sMatch.fit > sNoMatch.fit)
    assert.equal(sMatch.familyBoost, 0.25)
    assert.equal(sNoMatch.familyBoost, 0)
  })

  it('slackPenalty decreases fit for busy agents', () => {
    const task = makeTask()
    const idle = makeAgent({ inProgressCount: 0 })
    const busy = makeAgent({ inProgressCount: 2 })
    const sIdle = scoreTaskAgentPair(task, idle, NOW)
    const sBusy = scoreTaskAgentPair(task, busy, NOW)
    assert.ok(sIdle.fit > sBusy.fit)
  })

  it('ageBoost increases fit for stale tasks', () => {
    const fresh = makeTask({ updatedAt: NOW.toISOString() })
    const stale = makeTask({
      updatedAt: new Date(NOW.getTime() - 24 * 60 * 60 * 1000).toISOString(),
    })
    const agent = makeAgent()
    const sFresh = scoreTaskAgentPair(fresh, agent, NOW)
    const sStale = scoreTaskAgentPair(stale, agent, NOW)
    assert.ok(sStale.fit > sFresh.fit)
    assert.ok(sStale.ageBoost > 0)
    assert.equal(sFresh.ageBoost, 0)
  })

  it('ageBoost caps at AGE_BOOST_CAP', () => {
    const veryOld = makeTask({
      updatedAt: new Date(NOW.getTime() - 100 * 24 * 60 * 60 * 1000).toISOString(),
    })
    const agent = makeAgent()
    const s = scoreTaskAgentPair(veryOld, agent, NOW)
    assert.equal(s.ageBoost, 0.5)
  })

  it('AC10: in-flight handoff outranks fresh ready backlog of equal priority', () => {
    const agent = makeAgent()
    const freshReady = scoreTaskAgentPair(makeTask({ status: 'ready', priority: 2 }), agent, NOW)
    const reviewHandoff = scoreTaskAgentPair(makeTask({ status: 'ready_for_review', priority: 2 }), agent, NOW)
    const qaHandoff = scoreTaskAgentPair(makeTask({ status: 'ready_for_qa', priority: 2 }), agent, NOW)
    assert.equal(freshReady.handoffBoost, 0)
    assert.equal(reviewHandoff.handoffBoost, 1)
    assert.ok(reviewHandoff.fit > freshReady.fit, 'review handoff beats equal-priority fresh ready')
    assert.ok(qaHandoff.fit > freshReady.fit, 'qa handoff beats equal-priority fresh ready')
  })

  it('AC10: handoff boost does not flip a genuinely higher-priority fresh task', () => {
    const agent = makeAgent()
    // Fresh ready at P1 vs handoff at P2 (lower priority): the higher-priority fresh task still wins.
    const higherPriorityFresh = scoreTaskAgentPair(makeTask({ status: 'ready', priority: 1 }), agent, NOW)
    const lowerPriorityHandoff = scoreTaskAgentPair(makeTask({ status: 'ready_for_review', priority: 2 }), agent, NOW)
    assert.ok(higherPriorityFresh.fit > lowerPriorityHandoff.fit, 'one full priority step still outweighs the handoff boost')
  })
})

// ---------------------------------------------------------------------------
// Fence tests
// ---------------------------------------------------------------------------

describe('dispatcher fence', () => {
  it('routes a compatible low-complexity task to Luna before Terra', () => {
    const luna = makeAgent({ id: 'luna', model: 'gpt-5.6-luna', tier: 4 })
    const terra = makeAgent({ id: 'terra', model: 'gpt-5.6-terra', tier: 5 })
    const task = makeTask({ id: 'low-task', complexity: 2 })
    const pairs = [luna, terra].map((agent) => {
      const breakdown = scoreTaskAgentPair(task, agent, NOW)
      return { task, agent, fit: breakdown.fit, breakdown }
    })

    const fenced = applyFence(pairs, [luna, terra])
    const selected = selectAssignments(fenced.kept, [task]).selections
    assert.deepEqual(selected.map((selection) => selection.agentId), ['luna'])
    assert.deepEqual(fenced.dropped.map((pair) => pair.agent.model), ['gpt-5.6-terra'])
  })

  it('keeps Terra for work above Luna capability', () => {
    const luna = makeAgent({ id: 'luna', model: 'gpt-5.6-luna', tier: 4 })
    const terra = makeAgent({ id: 'terra', model: 'gpt-5.6-terra', tier: 5 })
    const task = makeTask({ id: 'high-task', complexity: 5 })
    const pairs = [luna, terra].map((agent) => {
      const breakdown = scoreTaskAgentPair(task, agent, NOW)
      return { task, agent, fit: breakdown.fit, breakdown }
    })

    const fenced = applyFence(pairs, [luna, terra])
    const selected = selectAssignments(fenced.kept, [task]).selections
    assert.deepEqual(selected.map((selection) => selection.agentId), ['terra'])
    assert.deepEqual(fenced.dropped.map((pair) => pair.agent.model), [])
  })

  it('drops overqualified agent when lower-tier idle agent exists', () => {
    const tier5Agent = makeAgent({ id: 'strong', tier: 5 })
    const tier3Agent = makeAgent({ id: 'weak', tier: 3, isIdle: true })
    const task = makeTask({ complexity: 1 }) // fenceDelta = 5-1 = 4 >= 2

    const pair = makePair({ complexity: 1 }, { id: 'strong', tier: 5 })

    const result = applyFence([pair], [tier5Agent, tier3Agent])
    assert.equal(result.dropped.length, 1)
    assert.equal(result.dropped[0].agent.id, 'strong')
    assert.equal(result.kept.length, 0)
  })

  it('keeps agent when no lower-tier idle agent exists', () => {
    const tier5Agent = makeAgent({ id: 'strong', tier: 5 })
    const task = makeTask({ complexity: 1 })

    const pair = makePair({ complexity: 1 }, { id: 'strong', tier: 5 })

    // Only the strong agent exists
    const result = applyFence([pair], [tier5Agent])
    assert.equal(result.kept.length, 1)
    assert.equal(result.dropped.length, 0)
  })

  it('overrides fence for P0 + criticalPath', () => {
    const tier5Agent = makeAgent({ id: 'strong', tier: 5 })
    const tier3Agent = makeAgent({ id: 'weak', tier: 3, isIdle: true })

    const pair = makePair(
      { complexity: 1, priority: 0, criticalPath: true },
      { id: 'strong', tier: 5 }
    )

    const result = applyFence([pair], [tier5Agent, tier3Agent])
    assert.equal(result.kept.length, 1)
    assert.equal(result.dropped.length, 0)
    assert.equal(result.kept[0].breakdown.fenceOverridden, true)
  })

  it('does not override fence for P0 without criticalPath', () => {
    const tier5Agent = makeAgent({ id: 'strong', tier: 5 })
    const tier3Agent = makeAgent({ id: 'weak', tier: 3, isIdle: true })

    const pair = makePair(
      { complexity: 1, priority: 0, criticalPath: false },
      { id: 'strong', tier: 5 }
    )

    const result = applyFence([pair], [tier5Agent, tier3Agent])
    assert.equal(result.dropped.length, 1)
    assert.equal(result.kept.length, 0)
  })

  it('does not trigger fence when delta < FENCE_THRESHOLD', () => {
    // tier 3 agent, complexity 2 → delta=1 < 2
    const pair = makePair({ complexity: 2 }, { id: 'agent-t3', tier: 3 })
    const weakAgent = makeAgent({ id: 'agent-t2', tier: 2, isIdle: true })

    const result = applyFence([pair], [makeAgent({ id: 'agent-t3', tier: 3 }), weakAgent])
    assert.equal(result.kept.length, 1)
    assert.equal(result.dropped.length, 0)
  })
})

// ---------------------------------------------------------------------------
// Selection / tie-breaking tests
// ---------------------------------------------------------------------------

describe('dispatcher selection', () => {
  it('deterministic: same inputs produce same output', () => {
    // Use different priorities so each agent gets a distinct best task
    const tasks = [
      makeTask({ id: 'T1', priority: 0, complexity: 3 }),
      makeTask({ id: 'T2', priority: 2, complexity: 3 }),
    ]
    const agents = [
      makeAgent({ id: 'A1', tier: 3 }),
      makeAgent({ id: 'A2', tier: 3 }),
    ]

    // Score all pairs
    const pairs: ScoredPair[] = []
    for (const t of tasks) {
      for (const a of agents) {
        const b = scoreTaskAgentPair(t, a, NOW)
        pairs.push({ task: t, agent: a, fit: b.fit, breakdown: b })
      }
    }

    const r1 = selectAssignments(pairs, tasks)
    const r2 = selectAssignments(pairs, tasks)

    assert.equal(r1.selections.length, r2.selections.length)
    assert.ok(r1.selections.length > 0, 'should have at least one selection')
    // Same assignments across runs
    for (let i = 0; i < r1.selections.length; i++) {
      assert.equal(r1.selections[i].taskId, r2.selections[i].taskId)
      assert.equal(r1.selections[i].agentId, r2.selections[i].agentId)
    }
  })

  it('assigns higher-fit pair first', () => {
    const highTask = makeTask({ id: 'T-high', priority: 0, criticalPath: true })
    const lowTask = makeTask({ id: 'T-low', priority: 4, criticalPath: false })
    const agent = makeAgent({ id: 'A1', tier: 3 })

    const bHigh = scoreTaskAgentPair(highTask, agent, NOW)
    const bLow = scoreTaskAgentPair(lowTask, agent, NOW)

    const pairs: ScoredPair[] = [
      { task: lowTask, agent, fit: bLow.fit, breakdown: bLow },
      { task: highTask, agent, fit: bHigh.fit, breakdown: bHigh },
    ]

    const result = selectAssignments(pairs, [highTask, lowTask])
    assert.equal(result.selections.length, 1)
    assert.equal(result.selections[0].taskId, 'T-high')
    assert.equal(result.holds.length, 1)
    assert.equal(result.holds[0].taskId, 'T-low')
  })

  it('emits holds for tasks with no eligible pairs', () => {
    const task = makeTask({ id: 'T-orphan' })
    const result = selectAssignments([], [task])
    assert.equal(result.selections.length, 0)
    assert.equal(result.holds.length, 1)
    assert.equal(result.holds[0].taskId, 'T-orphan')
  })

  it('emits awaiting_workflow_gate for non-executionReady tasks', () => {
    const task = makeTask({ id: 'T-gated', executionReady: false })
    const result = selectAssignments([], [task])
    assert.equal(result.holds[0].reasonCode, 'awaiting_workflow_gate')
  })

  it('records topAlternative in decision', () => {
    // Use complexity 5 so tier-5 agent gets a perfect match, tier-3 does not
    const task = makeTask({ id: 'T1', priority: 0, complexity: 5 })
    const agentA = makeAgent({ id: 'A1', tier: 5 })
    const agentB = makeAgent({ id: 'A2', tier: 3 })

    const bA = scoreTaskAgentPair(task, agentA, NOW)
    const bB = scoreTaskAgentPair(task, agentB, NOW)

    // A1 (tier 5, complexity 5) should score higher
    assert.ok(bA.fit > bB.fit, `A1 fit ${bA.fit} should > A2 fit ${bB.fit}`)

    const pairs: ScoredPair[] = [
      { task, agent: agentA, fit: bA.fit, breakdown: bA },
      { task, agent: agentB, fit: bB.fit, breakdown: bB },
    ]

    const result = selectAssignments(pairs, [task])
    assert.equal(result.selections.length, 1)
    assert.equal(result.selections[0].agentId, 'A1')
    assert.ok(result.selections[0].decision.topAlternative)
    assert.equal(result.selections[0].decision.topAlternative!.agentId, 'A2')
  })

  it('tie-breaks by task.id when all else equal', () => {
    const t1 = makeTask({ id: 'aaa-task' })
    const t2 = makeTask({ id: 'zzz-task' })
    const a1 = makeAgent({ id: 'A1' })
    const a2 = makeAgent({ id: 'A2' })

    const pairs: ScoredPair[] = [
      { task: t2, agent: a2, ...(() => { const b = scoreTaskAgentPair(t2, a2, NOW); return { fit: b.fit, breakdown: b } })() },
      { task: t1, agent: a1, ...(() => { const b = scoreTaskAgentPair(t1, a1, NOW); return { fit: b.fit, breakdown: b } })() },
    ]

    const result = selectAssignments(pairs, [t1, t2])
    assert.equal(result.selections.length, 2)
    // Both assigned; deterministic ordering
    const ids = result.selections.map((s) => s.taskId).sort()
    assert.deepEqual(ids, ['aaa-task', 'zzz-task'])
  })
})

// ---------------------------------------------------------------------------
// Spec worked examples
// ---------------------------------------------------------------------------

describe('dispatcher worked examples from spec', () => {
  it('Example 1: critical-path high-complexity → strong agent selected', () => {
    const task = makeTask({
      id: 'T',
      priority: 0,
      complexity: 5,
      criticalPath: true,
      dependentCount: 4,
    })
    const opus = makeAgent({ id: 'A', tier: 5, family: 'claude' })
    const sonnet = makeAgent({ id: 'B', tier: 4, family: 'claude' })

    const sA = scoreTaskAgentPair(task, opus, NOW)
    const sB = scoreTaskAgentPair(task, sonnet, NOW)

    // Opus should score higher
    assert.ok(sA.fit > sB.fit, `Opus fit ${sA.fit} should > Sonnet fit ${sB.fit}`)

    // Fence: fenceDelta(A) = 5-5 = 0 → no fence
    const pairs: ScoredPair[] = [
      { task, agent: opus, fit: sA.fit, breakdown: sA },
      { task, agent: sonnet, fit: sB.fit, breakdown: sB },
    ]
    const fenced = applyFence(pairs, [opus, sonnet])
    assert.equal(fenced.dropped.length, 0)

    // Selection: A wins
    const result = selectAssignments(fenced.kept, [task])
    assert.equal(result.selections.length, 1)
    assert.equal(result.selections[0].agentId, 'A')
  })

  it('Example 2: low-complexity routine → fence drops strong agent, weak selected', () => {
    const task = makeTask({
      id: 'T',
      priority: 3,
      complexity: 1,
      criticalPath: false,
      dependentCount: 0,
    })
    const opus = makeAgent({ id: 'A', tier: 5, isIdle: true })
    const haiku = makeAgent({ id: 'C', tier: 3, isIdle: true })

    const sA = scoreTaskAgentPair(task, opus, NOW)
    const sC = scoreTaskAgentPair(task, haiku, NOW)

    const pairs: ScoredPair[] = [
      { task, agent: opus, fit: sA.fit, breakdown: sA },
      { task, agent: haiku, fit: sC.fit, breakdown: sC },
    ]

    // Fence: opus tier 5, complexity 1 → delta 4 >= 2 AND haiku is idle
    const fenced = applyFence(pairs, [opus, haiku])
    assert.equal(fenced.dropped.length, 1)
    assert.equal(fenced.dropped[0].agent.id, 'A')
    assert.equal(fenced.kept.length, 1)
    assert.equal(fenced.kept[0].agent.id, 'C')

    // Selection picks haiku
    const result = selectAssignments(fenced.kept, [task])
    assert.equal(result.selections[0].agentId, 'C')
  })
})
