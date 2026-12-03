import test from 'node:test'
import assert from 'node:assert/strict'
import { partialRecord } from './support/partial-shape.js'

import {
  runSimulationScenario,
  type SimulationScenario
} from '../src/benchmark/simulation.js'
import {
  buildSimulationRunReport,
  renderSimulationMarkdownReport
} from '../src/benchmark/simulation-report.js'
import { createBenchmarkMemoryConfig } from '../src/benchmark/isolation.js'
import {
  STAGE_BACKLOG_WAKE_COOLDOWN_MS,
  STAGE_BACKLOG_WAKE_REGRESSION_ID,
  findFirstStageClaim,
  findFirstStageReady,
  runStageBacklogWakeRegressionScenario
} from '../src/benchmark/scenarios/stage-backlog-wake.js'
import {
  DEFAULT_STALE_AGENTS_IDLE_DURATION_MS,
  DEFAULT_STALE_AGENTS_TIMEOUT_MS,
  STALE_AGENTS_WAKE_SCENARIO_ID,
  createStaleAgentsBenchmarkRuntimeOverrides,
  runStaleAgentsWakeScenario
} from '../src/benchmark/scenarios/stale-agents-wake.js'

function baseScenario(): SimulationScenario {
  return partialRecord<SimulationScenario>({
    id: 'deterministic-scenario',
    seed: 42,
    agents: [
      { id: 'dev-1', family: 'codex', model: 'fake-dev', roles: ['dev'], tier: 4, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 3, maxParallel: 1 },
      { id: 'reviewer-2', family: 'codex', model: 'fake-reviewer-2', roles: ['reviewer'], tier: 3, maxParallel: 1 },
      { id: 'qa-1', family: 'codex', model: 'fake-qa', roles: ['qa'], tier: 3, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'sprint-1',
        tasks: [
          {
            id: 'task-a',
            title: 'Build API',
            status: 'ready',
            priority: 1,
            complexity: 3,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 5, review: 2, qa: 1, rework: 3 },
            failureRates: { implementation: 0, review: 1, qa: 0 },
            reworkLimit: 1
          },
          {
            id: 'task-b',
            title: 'Wire UI',
            status: 'ready',
            priority: 2,
            complexity: 2,
            requiredRoles: ['dev'],
            dependencies: ['task-a'],
            estimatedDurations: { implementation: 4, review: 1, qa: 1 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          }
        ]
      }
    ],
    options: { allowSodRelaxation: false, maxIterations: 1000 }
  })
}

test('simulation runner is deterministic for the same seed and scenario', () => {
  const first = runSimulationScenario(baseScenario())
  const second = runSimulationScenario(baseScenario())

  assert.deepEqual(first.events, second.events)
  assert.deepEqual(first.tasks, second.tasks)
  assert.deepEqual(first.kpis, second.kpis)
})

test('simulation runner records a minimal dev review QA flow with exact KPIs', () => {
  const result = runSimulationScenario({
    id: 'minimal-dev-review-qa',
    seed: 11,
    agents: [
      { id: 'dev-1', family: 'codex', model: 'fake-dev', roles: ['dev'], tier: 3, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 3, maxParallel: 1 },
      { id: 'qa-1', family: 'codex', model: 'fake-qa', roles: ['qa'], tier: 3, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'sprint-1',
        tasks: [
          {
            id: 'task-1',
            title: 'One task',
            status: 'ready',
            priority: 0,
            complexity: 2,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 2, review: 1, qa: 1 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          }
        ]
      }
    ],
    options: { allowSodRelaxation: false, maxIterations: 100 }
  })

  assert.equal(result.completed, true)
  assert.equal(result.stalled, false)
  assert.equal(result.kpis.makespan, 4)
  assert.equal(result.kpis.totalSimulatedTime, 4)
  assert.equal(result.kpis.tasksCompleted, 1)
  assert.equal(result.kpis.wakeAttempts, 3)
  assert.equal(result.kpis.wakeRefusals, 0)
  assert.equal(result.kpis.noAssignmentCount, 0)
  assert.equal(result.kpis.idleAgentMinutes, 8)
  assert.equal(result.kpis.agentUtilization['dev-1'].busyTime, 2)
  assert.equal(result.kpis.agentUtilization['reviewer-1'].busyTime, 1)
  assert.equal(result.kpis.agentUtilization['qa-1'].busyTime, 1)
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(result.kpis.queueWaitByStatus).map(([status, wait]) => [status, wait.count])
    ),
    { ready: 1, ready_for_review: 1, ready_for_qa: 1 }
  )

  const claims = result.events
    .filter((event) => event.type === 'task_claimed')
    .map((event) => [event.fromStatus, event.toStatus, event.agentId])
  assert.deepEqual(claims, [
    ['ready', 'in_progress', 'dev-1'],
    ['ready_for_review', 'review_in_progress', 'reviewer-1'],
    ['ready_for_qa', 'qa_in_progress', 'qa-1']
  ])

  assert.equal(result.events.filter((event) => event.type === 'wake_attempted').length, result.kpis.wakeAttempts)
  assert.equal(result.events.filter((event) => event.type === 'wake_refused').length, result.kpis.wakeRefusals)
  assert.ok(result.events.some((event) => event.type === 'task_done' && event.toStatus === 'done'))
  for (let index = 1; index < result.events.length; index += 1) {
    assert.ok(result.events[index - 1].at <= result.events[index].at)
  }

  const idleByAgent = new Map<string, number>()
  for (const event of result.events.filter((event) => event.type === 'agent_idle')) {
    assert.ok(event.agentId)
    idleByAgent.set(event.agentId, (idleByAgent.get(event.agentId) || 0) + (event.duration ?? 0))
  }
  assert.equal(idleByAgent.get('dev-1'), 2)
  assert.equal(idleByAgent.get('reviewer-1'), 3)
  assert.equal(idleByAgent.get('qa-1'), 3)
})

test('simulation runner completes a sprint end-to-end and aggregates KPIs', () => {
  const result = runSimulationScenario(baseScenario())

  assert.equal(result.completed, true)
  assert.equal(result.stalled, false)
  assert.equal(result.kpis.tasksCompleted, 2)
  assert.equal(result.kpis.makespan, 19)
  assert.equal(result.kpis.totalSimulatedTime, 19)
  assert.equal(result.kpis.reworkLoops, 1)
  assert.equal(result.kpis.wrongRoleAssignments, 0)
  assert.equal(result.kpis.stalledStageCount, 0)
  assert.equal(result.kpis.leadWakeCount, result.kpis.leadInterventions)
  assert.deepEqual(result.kpis.leadActionReasons, {})
  assert.equal(result.kpis.noAssignmentCount, result.kpis.wakeSkips)
  assert.ok(result.kpis.idleAgentMinutes > 0)
  assert.ok(result.kpis.averageUtilization > 0)
  assert.ok(result.kpis.averageUtilization <= 1)
  assert.ok(result.kpis.wakeAttempts > 0)
  assert.ok(result.kpis.queueWaitByStatus.ready.count >= 2)
  assert.ok(result.kpis.agentUtilization['dev-1'].busyTime > 0)
  assert.ok(result.kpis.agentUtilization['reviewer-1'].busyTime > 0)
  assert.ok(result.kpis.agentUtilization['reviewer-2'].busyTime > 0)
  assert.ok(result.kpis.agentUtilization['qa-1'].busyTime > 0)
  assert.ok(result.events.some((event) => event.type === 'task_released' && event.taskId === 'task-b'))
  assert.ok(result.tasks.every((task) => task.status === 'done'))
})

test('simulation markdown report renders final task status title-first', () => {
  const result = runSimulationScenario(baseScenario())
  const report = buildSimulationRunReport(result)
  const markdown = renderSimulationMarkdownReport(report)

  assert.equal(report.coverage.runnerMode, 'fake_in_memory')
  assert.equal(report.coverage.coverageMode, 'fake_in_memory_simulation')
  assert.ok(report.coverage.invariantChecks.every((check) => check.status === 'pass'))
  assert.match(markdown, /## Release Gate Coverage/)
  assert.match(markdown, /fake_in_memory_simulation/)
  assert.match(markdown, /memory-fixture retrieval quality/)
  assert.match(markdown, /- Build API \(task-a\): done/)
  assert.doesNotMatch(markdown, /- task-a: done/)
})

test('simulation invariant failures use title-first task references in reports', () => {
  const result = runSimulationScenario({
    ...baseScenario(),
    agents: [
      { id: 'reviewer-only', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 3, maxParallel: 1 }
    ],
    options: { allowSodRelaxation: false, maxIterations: 10 }
  })
  const report = buildSimulationRunReport(result, { expectComplete: true })
  const markdown = renderSimulationMarkdownReport(report)

  assert.equal(report.ok, false)
  assert.ok(report.coverage.invariantChecks.some((check) =>
    check.code === 'expected_completion_not_met' && check.status === 'fail'
  ))
  assert.ok(report.invariantFailures.some((failure) =>
    failure.message.includes('Build API (task-a):ready')
  ))
  assert.match(markdown, /Build API \(task-a\):ready/)
  assert.doesNotMatch(markdown, /task-a:ready/)
})

test('simulation runner clears incompatible ready-task pins instead of assigning wrong-role work', () => {
  const result = runSimulationScenario({
    id: 'wrong-role-pin',
    seed: 7,
    agents: [
      { id: 'reviewer-qa', family: 'codex', model: 'fake-stage-agent', roles: ['reviewer', 'qa'], tier: 3, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'sprint-1',
        tasks: [
          {
            id: 'dev-only',
            title: 'Dev-only work',
            status: 'ready',
            priority: 0,
            complexity: 2,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 2, review: 1, qa: 1 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0,
            assignedAgentId: 'reviewer-qa'
          }
        ]
      }
    ],
    options: { allowSodRelaxation: false, maxIterations: 10 }
  })

  assert.equal(result.completed, false)
  assert.equal(result.stalled, true)
  assert.equal(result.kpis.invalidPinsCleared, 1)
  assert.equal(result.kpis.wrongRoleAssignments, 0)
  assert.ok(result.kpis.noAssignmentCount > 0)
  assert.equal(result.kpis.noAssignmentCount, result.kpis.wakeSkips)
  assert.equal(result.tasks[0].status, 'ready')
  assert.ok(result.events.some((event) => event.type === 'invalid_pin_cleared'))
  assert.ok(result.events.some((event) => event.type === 'dispatch_held' && event.reason === 'awaiting_role'))
})

test('release-critical wake regression baseline shows stage backlog can stall unclaimed', () => {
  const { scenario, result, report } = runStageBacklogWakeRegressionScenario({
    stageBacklogWakesEnabled: false
  })

  assert.equal(scenario.id, STAGE_BACKLOG_WAKE_REGRESSION_ID)
  assert.ok(scenario.agents.some((agent) => agent.roles.includes('dev')))
  assert.ok(scenario.agents.some((agent) => agent.roles.includes('reviewer')))
  assert.ok(scenario.agents.some((agent) => agent.roles.includes('qa')))
  assert.ok(scenario.agents.some((agent) => agent.roles.includes('lead')))
  assert.equal(result.completed, false)
  assert.equal(result.stalled, true)
  assert.equal(report.stageBacklog.ready_for_review, 1)
  assert.equal(report.stageBacklog.ready_for_qa, 0)
  assert.equal(report.averageUtilization, result.kpis.averageUtilization)
  assert.equal(report.idleAgentMinutes, result.kpis.idleAgentMinutes)
  assert.equal(report.stalledStageCount, 1)
  assert.equal(report.noAssignmentCount, result.kpis.noAssignmentCount)
  assert.equal(report.wakeSkips, result.kpis.wakeSkips)
  assert.equal(report.leadWakeCount, result.kpis.leadWakeCount)
  assert.deepEqual(report.leadActionReasons, result.kpis.leadActionReasons)
  assert.equal(findFirstStageClaim(result.events, 'stage-backlog-api', 'ready_for_review'), undefined)
  assert.equal(report.idleTimeByAgent['reviewer-1'], result.kpis.totalSimulatedTime)
  assert.equal(report.idleTimeByAgent['qa-1'], result.kpis.totalSimulatedTime)
  assert.ok(result.events.some((event) => event.type === 'simulation_stalled'))

  const markdown = renderSimulationMarkdownReport(buildSimulationRunReport(result))
  assert.match(markdown, /- Idle agent minutes: 9/)
  assert.match(markdown, /- Stalled stage count: 1/)
  assert.match(markdown, /- Lead wakes: 0/)
  assert.match(markdown, /- Lead action reasons: none/)
})

test('release-critical wake regression claims reviewer and QA stage backlog under fixed policy', () => {
  const { result, report } = runStageBacklogWakeRegressionScenario()

  assert.equal(result.completed, true)
  assert.equal(result.stalled, false)
  assert.equal(report.stageBacklog.ready_for_review, 0)
  assert.equal(report.stageBacklog.ready_for_qa, 0)
  assert.equal(result.kpis.tasksCompleted, 2)
  assert.equal(result.kpis.wrongRoleAssignments, 0)
  assert.equal(result.kpis.sodFallbacks, 0)
  assert.equal(report.idleAgentMinutes, result.kpis.idleAgentMinutes)
  assert.equal(report.stalledStageCount, 0)
  assert.equal(report.noAssignmentCount, result.kpis.noAssignmentCount)
  assert.equal(report.wakeSkips, result.kpis.wakeSkips)
  assert.equal(report.leadWakeCount, result.kpis.leadWakeCount)
  assert.deepEqual(report.leadActionReasons, result.kpis.leadActionReasons)
  assert.ok(report.averageUtilization > 0)
  assert.equal(result.kpis.queueWaitByStatus.ready_for_review.count, 2)
  assert.equal(result.kpis.queueWaitByStatus.ready_for_qa.count, 2)
  assert.ok(result.kpis.queueWaitByStatus.ready_for_review.max <= STAGE_BACKLOG_WAKE_COOLDOWN_MS)
  assert.ok(result.kpis.queueWaitByStatus.ready_for_qa.max <= STAGE_BACKLOG_WAKE_COOLDOWN_MS)
  assert.ok(report.idleTimeByAgent['reviewer-1'] < result.kpis.totalSimulatedTime)
  assert.ok(report.idleTimeByAgent['qa-1'] < result.kpis.totalSimulatedTime)

  const reviewReady = findFirstStageReady(result.events, 'stage-backlog-api', 'ready_for_review')
  const reviewClaim = findFirstStageClaim(result.events, 'stage-backlog-api', 'ready_for_review')
  assert.ok(reviewReady)
  assert.ok(reviewClaim)
  assert.equal(reviewClaim.agentId, 'reviewer-1')
  assert.ok(reviewClaim.at - reviewReady.at <= STAGE_BACKLOG_WAKE_COOLDOWN_MS)

  const qaReady = findFirstStageReady(result.events, 'stage-backlog-api', 'ready_for_qa')
  const qaClaim = findFirstStageClaim(result.events, 'stage-backlog-api', 'ready_for_qa')
  assert.ok(qaReady)
  assert.ok(qaClaim)
  assert.equal(qaClaim.agentId, 'qa-1')
  assert.ok(qaClaim.at - qaReady.at <= STAGE_BACKLOG_WAKE_COOLDOWN_MS)
})

test('simulation scenario stale agents wake: verifies accelerated clock starvation, lead wake, and operator recovery', () => {
  const { scenario, result, report } = runStaleAgentsWakeScenario()

  assert.equal(scenario.id, STALE_AGENTS_WAKE_SCENARIO_ID)
  assert.equal(report.mode, 'fake_accelerated_clock')
  assert.equal(report.returnMode, 'all_agents')
  assert.equal(report.staleDurationMs, DEFAULT_STALE_AGENTS_IDLE_DURATION_MS)
  assert.equal(report.configuredTimeouts.agentHeartbeatTtlMs, DEFAULT_STALE_AGENTS_TIMEOUT_MS)
  assert.equal(report.configuredTimeouts.channelPresenceTtlMs, DEFAULT_STALE_AGENTS_TIMEOUT_MS)
  assert.equal(result.completed, true)
  assert.equal(result.stalled, false)

  // task-stale-waiting becomes ready at t=5 (when task-initial is done)
  // dev-1 is busy with task-long-delay from t=5 to t=55.
  // task-stale-waiting waits in queue. With starvationTtlMs = 20:
  // starvation happens at t=25 (5 + 20), resulting in an escalated hold.
  assert.ok(result.kpis.leadWakeCount > 0, `Expected lead wake count > 0, got ${result.kpis.leadWakeCount}`)
  assert.ok(report.leadInterventions > 0)
  assert.ok(report.noAssignmentCount > 0)

  // Verify explicit operator check-in / return event modeling (AC2)
  assert.ok(result.events.some((e) => e.type === 'operator_check_in'), 'Expected operator_check_in event')

  // Verify stale recovery, duplicate assignments, and dispatch latency metrics (AC3)
  assert.ok(result.kpis.staleRecoveryCount > 0, 'Expected staleRecoveryCount > 0')
  assert.equal(report.staleRecoveryCount, result.kpis.staleRecoveryCount)
  assert.equal(result.kpis.duplicateAssignmentCount, 0, 'Expected 0 duplicate assignments')
  assert.ok(result.kpis.averageDispatchLatency > 0, 'Expected averageDispatchLatency > 0')
  assert.equal(report.averageDispatchLatency, result.kpis.averageDispatchLatency)
  assert.equal(report.failedRebinds.length, 0)
  assert.deepEqual(report.recoveredAgents.sort(), ['dev-1', 'lead-1', 'qa-1', 'reviewer-1'])
  assert.deepEqual(report.ghostIdentitiesCleared.sort(), [
    'ghost-dev-previous',
    'ghost-lead-previous',
    'ghost-qa-previous',
    'ghost-reviewer-previous'
  ])
  assert.deepEqual(report.ghostIdentitiesRetained, [])
  assert.equal(report.leadRecoveryDecision.decision, 'preserved_live_lead')
  assert.ok(Number.isFinite(report.firstTaskResumeLatencyMs))
  assert.ok(report.firstTaskResumeLatencyMs >= 0)
  assert.equal(report.operatorInterventionCount, 1)
  assert.deepEqual(report.pendingWorkRediscovered.sort(), [
    'task-final-smoke',
    'task-initial',
    'task-long-delay',
    'task-stale-waiting'
  ])

  // All 4 tasks should end up done
  assert.equal(result.kpis.tasksCompleted, 4)
  assert.equal(result.kpis.wrongRoleAssignments, 0)

  // Average utilization and agent utilization should be populated
  assert.ok(report.averageUtilization > 0)
  assert.ok(report.agentUtilization['dev-1'].busyTime > 0)
  assert.equal(report.realTerminalPilot.supported, true)
  assert.match(report.realTerminalPilot.followUp, /dry-run\/no-spawn real-terminal harness/)
})

test('simulation scenario stale agents wake: lead-only return preserves worker ghosts until routed wake', () => {
  const { result, report } = runStaleAgentsWakeScenario({
    returnMode: 'lead_only',
    idleDurationMs: 75,
    timeouts: {
      agentHeartbeatTtlMs: 10,
      channelPresenceTtlMs: 10,
      sessionTtlMs: 10,
      terminalBindingTtlMs: 10
    }
  })

  assert.equal(result.completed, true)
  assert.equal(report.returnMode, 'lead_only')
  assert.equal(report.staleDurationMs, 75)
  assert.equal(report.configuredTimeouts.agentHeartbeatTtlMs, 10)
  assert.equal(report.leadRecoveryDecision.decision, 'reclaimed_stale_lead')
  assert.deepEqual(report.recoveredAgents, ['lead-1'])
  assert.deepEqual(report.ghostIdentitiesCleared, ['ghost-lead-previous'])
  assert.deepEqual(report.ghostIdentitiesRetained.sort(), [
    'ghost-dev-previous',
    'ghost-qa-previous',
    'ghost-reviewer-previous'
  ])
  assert.equal(report.failedRebinds.length, 0)
  assert.equal(report.operatorInterventionCount, 2)
  assert.ok(report.identityRebinds.every((event) => event.stolenIdentity === false))
  assert.equal(
    report.identityRebinds.find((event) => event.agentId === 'dev-1')?.status,
    'pending_lead_route'
  )
})

test('stale agents benchmark timeout overrides are scoped to benchmark config copies', () => {
  const base = createBenchmarkMemoryConfig({
    dataDir: '/tmp/codorq-sim-base',
    dbPath: '/tmp/codorq-sim-base/memory.db',
    memoryDir: '/tmp/codorq-sim-base/memory',
    longTermMemoryPath: '/tmp/codorq-sim-base/MEMORY.md',
    namespace: 'simulation-scope-test'
  })
  const originalHeartbeatTtl = base.agentHeartbeatTtlMs
  const originalWakeAckTimeout = base.scheduler.wakeAckTimeoutMs
  const originalAssignedTimeout = base.scheduler.assignedNotClaimedTimeoutMs

  const scoped = createStaleAgentsBenchmarkRuntimeOverrides(base, {
    agentHeartbeatTtlMs: 15,
    channelPresenceTtlMs: 16,
    sessionTtlMs: 17,
    terminalBindingTtlMs: 18,
    wakeAckTimeoutMs: 19,
    assignedNotClaimedTimeoutMs: 20
  })

  assert.equal(scoped.config.agentHeartbeatTtlMs, 15)
  assert.equal(scoped.config.scheduler.wakeAckTimeoutMs, 19)
  assert.equal(scoped.config.scheduler.assignedNotClaimedTimeoutMs, 20)
  assert.equal(scoped.channelPresenceTtlMs, 16)
  assert.equal(scoped.sessionTtlMs, 17)
  assert.equal(scoped.terminalBindingTtlMs, 18)
  assert.equal(scoped.env.CODORQ_AGENT_HEARTBEAT_TTL_MS, '15')
  assert.equal(scoped.env.CODORQ_CHANNEL_PRESENCE_TTL_MS, '16')
  assert.equal(scoped.env.CODORQ_SIMULATION_SESSION_TTL_MS, '17')
  assert.equal(scoped.env.CODORQ_SIMULATION_TERMINAL_BINDING_TTL_MS, '18')

  assert.equal(base.agentHeartbeatTtlMs, originalHeartbeatTtl)
  assert.equal(base.scheduler.wakeAckTimeoutMs, originalWakeAckTimeout)
  assert.equal(base.scheduler.assignedNotClaimedTimeoutMs, originalAssignedTimeout)
})
