import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PHASE3_S1_SIMULATION_SCENARIO_ID,
  PHASE3_S3_SIMULATION_SCENARIO_ID,
  PHASE3_S5_SIMULATION_SCENARIO_ID,
  PHASE3_S7_SIMULATION_SCENARIO_ID,
  createPhase3LowBacklogScenario,
  createPhase3ReviewQaBottleneckScenario,
  createPhase3ReworkLoopScenario,
  createPhase3ServiceRefactorScenario,
  runPhase3LowBacklogScenario,
  runPhase3ReviewQaBottleneckScenario,
  runPhase3ReworkLoopScenario,
  runPhase3ServiceRefactorScenario
} from '../src/benchmark/scenarios/real-agent-phase3-simulations.js'
import { parseSimulationScenario, runSimulationScenario } from '../src/benchmark/simulation.js'
import { createPhase3RealAgentScenarioPack } from '../src/benchmark/scenarios/real-agent-phase3.js'

test('phase 3 executable scenarios line up with the reviewed catalog ids', () => {
  const catalogIds = new Set(createPhase3RealAgentScenarioPack().scenarios.map((scenario) => scenario.id))
  for (const scenarioId of [
    PHASE3_S1_SIMULATION_SCENARIO_ID,
    PHASE3_S3_SIMULATION_SCENARIO_ID,
    PHASE3_S5_SIMULATION_SCENARIO_ID,
    PHASE3_S7_SIMULATION_SCENARIO_ID
  ]) {
    assert.ok(catalogIds.has(scenarioId as never), `${scenarioId} must exist in the phase 3 catalog`)
  }
})

test('phase 3 scenario definitions parse against the simulation schema', () => {
  const scenarios = [
    createPhase3LowBacklogScenario('replenished'),
    createPhase3LowBacklogScenario('exhausted'),
    createPhase3ReviewQaBottleneckScenario('strict_sod'),
    createPhase3ReviewQaBottleneckScenario('audited_relaxation'),
    createPhase3ReworkLoopScenario('single_cycle'),
    createPhase3ReworkLoopScenario('repeated_cycles'),
    createPhase3ServiceRefactorScenario('serialized_slices'),
    createPhase3ServiceRefactorScenario('unpartitioned_slices')
  ]
  for (const scenario of scenarios) {
    assert.deepEqual(parseSimulationScenario(scenario), scenario)
  }
})

test('phase 3 scenarios are deterministic across repeated runs', () => {
  const scenarios = [
    createPhase3LowBacklogScenario('exhausted'),
    createPhase3ReviewQaBottleneckScenario('audited_relaxation'),
    createPhase3ReworkLoopScenario('repeated_cycles'),
    createPhase3ServiceRefactorScenario('unpartitioned_slices')
  ]
  for (const scenario of scenarios) {
    const first = runSimulationScenario(scenario)
    const second = runSimulationScenario(scenario)
    assert.deepEqual(second.kpis, first.kpis)
    assert.deepEqual(second.tasks, first.tasks)
    assert.deepEqual(second.events, first.events)
  }
})

test('S1 replenished backlog keeps workers busy without lead escalation', () => {
  const { report, result } = runPhase3LowBacklogScenario('replenished')

  assert.equal(report.scenarioId, PHASE3_S1_SIMULATION_SCENARIO_ID)
  assert.equal(report.completed, true)
  assert.equal(report.stalled, false)
  assert.equal(report.backlogExhausted, false)
  assert.equal(report.tasksCompleted, 2)
  assert.equal(report.noAssignmentCount, 0, 'a replenished queue must not accumulate silent holds')
  assert.equal(report.leadWakeCount, 0)
  assert.equal(report.starvationEscalations, 0)
  assert.deepEqual(report.replenishmentClaimed, ['s1-seed-task', 's1-replenished-followup'])
  assert.ok(result.tasks.every((task) => task.status === 'done'))
})

test('S1 exhausted backlog accumulates holds and escalates to the lead', () => {
  const { report, result } = runPhase3LowBacklogScenario('exhausted')
  const replenished = runPhase3LowBacklogScenario('replenished').report

  assert.equal(report.completed, false)
  assert.equal(report.stalled, true)
  assert.equal(report.backlogExhausted, true)
  assert.ok(report.noAssignmentCount > 0, 'an unexecutable residue task must register no-assignment holds')
  assert.ok(report.leadWakeCount >= 1, 'starvation must raise a lead wake')
  assert.equal(report.leadWakeCount, report.leadInterventions)
  assert.equal(report.leadActionReasons.escalate_to_lead, report.starvationEscalations)
  assert.ok(report.starvationEscalations >= 1)
  assert.ok(
    report.idleAgentMinutes > replenished.idleAgentMinutes,
    'backlog exhaustion must cost more idle agent time than a replenished queue'
  )

  const residue = result.tasks.find((task) => task.id === 's1-unexecutable-residue')
  assert.equal(residue?.status, 'ready')
  assert.equal(residue?.implementerAgentId, undefined)
  assert.ok(result.events.some((event) => event.type === 'simulation_stalled'))
  assert.ok(result.events.some((event) =>
    event.type === 'dispatch_held' && event.taskId === 's1-unexecutable-residue' && event.reason === 'awaiting_role'
  ))
})

test('S3 strict separation of duties holds QA instead of using the implementer', () => {
  const { report, result } = runPhase3ReviewQaBottleneckScenario('strict_sod')

  assert.equal(report.scenarioId, PHASE3_S3_SIMULATION_SCENARIO_ID)
  assert.equal(report.sodRelaxationAllowed, false)
  assert.equal(report.completed, false)
  assert.equal(report.stalled, true)
  assert.equal(report.tasksCompleted, 0)
  assert.equal(report.stalledStageCount, 1)
  assert.ok(report.qaCapacityHolds >= 1)
  assert.deepEqual(report.qaHoldReasons, ['no_eligible_agent'])
  assert.equal(report.sodFallbacks, 0, 'a strict run must not fall back to the implementer for QA')
  assert.equal(report.wrongRoleAssignments, 0, 'the idle reviewer and lead must not be handed QA work')

  const task = result.tasks[0]
  assert.equal(task.status, 'ready_for_qa')
  assert.equal(task.implementerAgentId, 'dev-qa-1')
  assert.equal(task.reviewerAgentId, 'reviewer-1')
  assert.equal(task.qaAgentId, undefined)
})

test('S3 audited relaxation completes QA and records the fallback', () => {
  const { report, result } = runPhase3ReviewQaBottleneckScenario('audited_relaxation')
  const strict = runPhase3ReviewQaBottleneckScenario('strict_sod').report

  assert.equal(report.sodRelaxationAllowed, true)
  assert.equal(report.completed, true)
  assert.equal(report.tasksCompleted, 1)
  assert.equal(report.qaCapacityHolds, 0)
  assert.ok(report.sodFallbacks >= 1, 'the relaxation must be visible as an SoD fallback')
  assert.equal(report.wrongRoleAssignments, 0)
  assert.ok(report.sodFallbacks > strict.sodFallbacks)

  const task = result.tasks[0]
  assert.equal(task.status, 'done')
  assert.equal(task.qaAgentId, 'dev-qa-1')
  assert.equal(task.reviewerAgentId, 'reviewer-1')
})

test('S5 QA failure returns through implementation and review exactly once', () => {
  const { report, result } = runPhase3ReworkLoopScenario('single_cycle')

  assert.equal(report.scenarioId, PHASE3_S5_SIMULATION_SCENARIO_ID)
  assert.equal(report.completed, true)
  assert.equal(report.reworkLimit, 1)
  assert.equal(report.reworkLoops, 1)
  assert.equal(report.qaFailureCycles, 1)
  assert.equal(report.reviewClaimsAfterFirstQaFailure, 1, 'review must not be skipped after the rework')
  assert.equal(report.qaPassRecordedBeforeDone, true)
  assert.equal(report.sodFallbacks, 0)
  assert.equal(report.wrongRoleAssignments, 0)

  const task = result.tasks[0]
  assert.equal(task.status, 'done')
  assert.equal(task.reworkCount, 1)

  const transitions = result.events
    .filter((event) => event.type !== 'agent_idle' && event.fromStatus && event.toStatus)
    .map((event) => `${event.fromStatus}->${event.toStatus}`)
  const reworkIndex = transitions.indexOf('qa_in_progress->qa_failed')
  assert.ok(reworkIndex >= 0, 'the deterministic QA failure must be observable')
  const afterRework = transitions.slice(reworkIndex + 1)
  assert.ok(afterRework.indexOf('qa_failed->in_progress') >= 0)
  assert.ok(
    afterRework.indexOf('in_progress->ready_for_review') < afterRework.indexOf('ready_for_qa->qa_in_progress'),
    'the fix must reach review before QA reruns'
  )
})

test('S5 repeated cycles stay bounded by the rework limit', () => {
  const { report, result } = runPhase3ReworkLoopScenario('repeated_cycles')

  assert.equal(report.reworkLimit, 3)
  assert.equal(report.reworkLoops, 3, 'reworkLoops must not exceed the configured limit')
  assert.equal(report.qaFailureCycles, 3)
  assert.equal(report.completed, true, 'a bounded rework loop must still terminate')
  assert.equal(report.stalled, false)
  assert.equal(report.qaPassRecordedBeforeDone, true)
  assert.equal(result.tasks[0].reworkCount, 3)
  assert.ok(
    report.makespan > runPhase3ReworkLoopScenario('single_cycle').report.makespan,
    'extra rework cycles must cost extra simulated time'
  )
})

test('S7 serialized slices never overlap on the shared hot file', () => {
  const { report } = runPhase3ServiceRefactorScenario('serialized_slices')

  assert.equal(report.scenarioId, PHASE3_S7_SIMULATION_SCENARIO_ID)
  assert.equal(report.completed, true)
  assert.equal(report.tasksCompleted, 2)
  assert.equal(report.concurrentHotFileClaims, 0)
  assert.equal(report.hotFileIntervals.length, 2)
  assert.equal(report.duplicateAssignmentCount, 0)
  assert.equal(report.wrongRoleAssignments, 0)
  assert.equal(report.reworkLoops, 0)
})

test('S7 unpartitioned slices expose concurrent hot-file work the dispatcher does not prevent', () => {
  const { report } = runPhase3ServiceRefactorScenario('unpartitioned_slices')
  const serialized = runPhase3ServiceRefactorScenario('serialized_slices').report

  assert.ok(
    report.concurrentHotFileClaims >= 1,
    'unpartitioned slices must be observably concurrent on the shared hot file'
  )
  assert.equal(report.completed, true)
  assert.equal(report.duplicateAssignmentCount, 0, 'concurrency here is partitioning, not duplicate assignment')
  assert.equal(report.wrongRoleAssignments, 0)
  assert.ok(report.makespan < serialized.makespan, 'the unsafe run is only faster, not safer')

  const agents = new Set(report.hotFileIntervals.map((interval) => interval.agentId))
  assert.equal(agents.size, 2, 'each slice must be held by a distinct dev agent')
})
