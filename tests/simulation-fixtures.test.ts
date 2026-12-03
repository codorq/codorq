import test from 'node:test'
import assert from 'node:assert/strict'

import { runSimulationScenario } from '../src/benchmark/simulation.js'
import {
  RuntimeFailureFixtureSchema,
  createRuntimeFailureFixtures,
  createStageBacklogRecoveryFixture,
  createStageBacklogStallFixture,
  createStaleReturnRecoveryFixture,
  type RuntimeFailureFixture
} from '../src/benchmark/scenarios/failure-fixtures.js'

test('runtime failure fixtures parse deterministically', () => {
  const fixtures = createRuntimeFailureFixtures()
  assert.deepEqual(fixtures.map((fixture) => fixture.id), [
    'stage-backlog-stall',
    'stage-backlog-recovery',
    'stale-return-wake-all',
    'stale-return-wake-lead-only'
  ])

  for (const fixture of fixtures) {
    const parsed = RuntimeFailureFixtureSchema.parse(fixture)
    assert.deepEqual(parsed, fixture)
    assert.equal(parsed.runnerMode, 'fake-runner-fixture')
    assert.ok(parsed.notes.some((note) => /fake-runner|fake runner|in-memory/i.test(note)))
    assert.ok(parsed.scenario.agents.length >= 1)
    assert.ok(parsed.scenario.sprints[0].tasks.length >= 1)
    assert.ok(parsed.expectedEventSequence.length > 0)
  }
})

test('stage-backlog stall fixture matches current in-memory runner output', () => {
  const fixture = createStageBacklogStallFixture()
  const result = runSimulationScenario(fixture.scenario)

  assert.equal(result.completed, fixture.expectedKpis.completed)
  assert.equal(result.stalled, fixture.expectedKpis.stalled)
  assertExpectation(result.kpis.tasksCompleted, fixture.expectedKpis.tasksCompleted)
  assertExpectation(result.kpis.stalledStageCount, fixture.expectedKpis.stalledStageCount)
  assertExpectation(result.kpis.idleAgentMinutes, fixture.expectedKpis.idleAgentMinutes)
  assertExpectation(result.kpis.wakeAttempts, fixture.expectedKpis.wakeAttempts)
  assertExpectation(result.kpis.wakeRefusals, fixture.expectedKpis.wakeRefusals)
  assertExpectation(result.kpis.wakeSkips, fixture.expectedKpis.wakeSkips)
  assertExpectation(result.kpis.leadWakeCount, fixture.expectedKpis.leadWakeCount)
  assertExpectation(result.kpis.noAssignmentCount, fixture.expectedKpis.noAssignmentCount)

  assertEventSequenceContains(result.events, fixture.expectedEventSequence)
  assert.equal(result.tasks.find((task) => task.id === 'stage-backlog-api')?.status, 'ready_for_review')
})

test('stage-backlog recovery fixture documents the enabled wake policy', () => {
  const fixture = createStageBacklogRecoveryFixture()
  const result = runSimulationScenario(fixture.scenario)

  assert.equal(fixture.wakePolicy.mode, 'stage_backlog_enabled')
  assert.equal(fixture.wakePolicy.stageBacklogWakesEnabled, true)
  assert.equal(result.completed, true)
  assert.equal(result.stalled, false)
  assert.equal(result.kpis.stalledStageCount, 0)
  assert.equal(result.kpis.tasksCompleted, 2)
  assertEventSequenceContains(result.events, fixture.expectedEventSequence)
})

test('stale-return fixtures define wake-all and wake-lead-only recovery expectations', () => {
  const wakeAll = createStaleReturnRecoveryFixture('wake_all')
  const wakeLeadOnly = createStaleReturnRecoveryFixture('wake_lead_only')

  assertStaleReturnFixture(wakeAll, 'operator_wake_all', 'operator_wake_all')
  assertStaleReturnFixture(wakeLeadOnly, 'operator_wake_lead_only', 'operator_wake_lead_only')
  assert.notDeepEqual(wakeAll.expectedEventSequence, wakeLeadOnly.expectedEventSequence)
  assert.deepEqual(wakeAll.expectedKpis.leadActionReasons, {})
  assert.deepEqual(wakeLeadOnly.expectedKpis.leadActionReasons, { stale_return_recovery: 1 })
  assertExpectation(1, wakeLeadOnly.expectedKpis.leadWakeCount)
})

function assertStaleReturnFixture(
  fixture: RuntimeFailureFixture,
  expectedPolicy: 'operator_wake_all' | 'operator_wake_lead_only',
  expectedEventType: string
): void {
  assert.equal(fixture.productionFailure, 'stale_return_recovery')
  assert.equal(fixture.wakePolicy.mode, expectedPolicy)
  assert.deepEqual(fixture.wakePolicy.acceleratedTime, {
    staleAfterMs: 60_000,
    operatorWakeAtMs: 90_000,
    tickMs: 5_000
  })
  assert.ok(fixture.expectedEventSequence.some((event) => event.type === 'agent_stale'))
  assert.ok(fixture.expectedEventSequence.some((event) => event.type === expectedEventType))
  assert.ok(fixture.integrationTodos.some((todo) => /fake liveness state transitions/i.test(todo)))
  assert.ok(fixture.notes.some((note) => /real-terminal benchmarks/i.test(note)))
  assert.equal(fixture.scenario.options.maxIterations, 1000)
  assert.ok(fixture.scenario.sprints[0].tasks.some((task) => task.id === 'stale-return-lead-checkpoint'))
}

function assertEventSequenceContains(
  events: ReadonlyArray<object>,
  expected: RuntimeFailureFixture['expectedEventSequence']
): void {
  let cursor = 0
  for (const expectedEvent of expected) {
    const index = events.findIndex((event, eventIndex) =>
      eventIndex >= cursor &&
      Object.entries(expectedEvent).every(([key, value]) => (event as Record<string, unknown>)[key] === value)
    )
    assert.notEqual(index, -1, `missing expected event ${JSON.stringify(expectedEvent)}`)
    cursor = index + 1
  }
}

function assertExpectation(
  actual: number,
  expectation: RuntimeFailureFixture['expectedKpis'][keyof RuntimeFailureFixture['expectedKpis']] | undefined
): void {
  if (expectation === undefined) return
  if (typeof expectation === 'number') {
    assert.equal(actual, expectation)
    return
  }
  if (typeof expectation !== 'object' || Array.isArray(expectation)) {
    throw new Error(`Unsupported numeric expectation: ${JSON.stringify(expectation)}`)
  }
  if ('exact' in expectation && expectation.exact !== undefined) {
    assert.equal(actual, expectation.exact)
  }
  if ('min' in expectation && expectation.min !== undefined) {
    assert.ok(actual >= expectation.min, `expected ${actual} >= ${expectation.min}`)
  }
  if ('max' in expectation && expectation.max !== undefined) {
    assert.ok(actual <= expectation.max, `expected ${actual} <= ${expectation.max}`)
  }
}
