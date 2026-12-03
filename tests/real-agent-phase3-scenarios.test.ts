import test from 'node:test'
import assert from 'node:assert/strict'

import {
  Phase3RealAgentScenarioPackSchema,
  createPhase3RealAgentScenarioPack,
  renderPhase3KpiReportTemplate
} from '../src/benchmark/scenarios/real-agent-phase3.js'

test('phase 3 real-agent scenario pack covers required orchestration cases', () => {
  const pack = createPhase3RealAgentScenarioPack()
  const parsed = Phase3RealAgentScenarioPackSchema.parse(pack)

  assert.equal(parsed.schemaVersion, 1)
  assert.deepEqual(parsed.scenarios.map((scenario) => scenario.id), [
    'phase3-s1-low-backlog-replenishment',
    'phase3-s2-stage-backlog-handoff',
    'phase3-s3-review-qa-bottleneck',
    'phase3-s4-stale-binding-recovery',
    'phase3-s5-qa-fail-rework-loop',
    'phase3-s6-memory-context-behavior',
    'phase3-s7-service-refactor-coordination'
  ])
  assert.deepEqual(parsed.scenarios.map((scenario) => scenario.planRef), [
    'S1',
    'S2',
    'S3',
    'S4',
    'S5',
    'S6',
    'S7'
  ])
  assert.deepEqual(parsed.agentMatrixFields, [
    'agentRuntimeFamily',
    'cliProcess',
    'modelProvider',
    'modelName',
    'codorqDisplayName',
    'physicalPaneId'
  ])

  for (const scenario of parsed.scenarios) {
    assert.match(scenario.sourcePlanSection, /SIMULATION_PHASE3_REAL_TERMINAL_SCENARIOS\.md#s[1-7]/)
    assert.ok(scenario.setup.length > 0, `${scenario.id} has setup`)
    assert.ok(scenario.expectedLeadActions.length > 0, `${scenario.id} has lead actions`)
    assert.ok(scenario.expectedAgentActions.length > 0, `${scenario.id} has agent actions`)
    assert.ok(scenario.successThresholds.length > 0, `${scenario.id} has success thresholds`)
    assert.ok(scenario.resetIsolation.some((line) => /disposable|isolated|cleanup|no production/i.test(line)))
    assert.ok(scenario.kpis.length > 0, `${scenario.id} has KPIs`)
  }

  assertScenarioHasKpi(parsed, 'phase3-s1-low-backlog-replenishment', 'idleAgentMinutes')
  assertScenarioHasKpi(parsed, 'phase3-s2-stage-backlog-handoff', 'queueWaitByStatus')
  assertScenarioHasKpi(parsed, 'phase3-s3-review-qa-bottleneck', 'sodFallbacks')
  assertScenarioHasKpi(parsed, 'phase3-s4-stale-binding-recovery', 'staleRecoveryCount')
  assertScenarioHasKpi(parsed, 'phase3-s5-qa-fail-rework-loop', 'reworkLoops')
  assertScenarioHasKpi(parsed, 'phase3-s6-memory-context-behavior', 'averagePrecision')
  assertScenarioHasKpi(parsed, 'phase3-s7-service-refactor-coordination', 'duplicateAssignmentCount')
  assert.ok(parsed.scenarios.some((scenario) => scenario.agentMatrixObservations.some((line) => /model provider/i.test(line))))
})

test('phase 3 KPI report template separates runtime, behavior, instruction, and memory failures', () => {
  const pack = createPhase3RealAgentScenarioPack()
  const markdown = renderPhase3KpiReportTemplate(pack)

  assert.deepEqual(pack.reportTemplate.failureBuckets, [
    'runtime_mechanics',
    'agent_behavior',
    'instruction_skill',
    'memory_correctness'
  ])
  assert.ok(pack.reportTemplate.requiredKpis.includes('wakeAttempts'))
  assert.ok(pack.reportTemplate.requiredKpis.includes('wake_attempts'))
  assert.ok(pack.reportTemplate.requiredKpis.includes('averageRecall'))
  assert.match(markdown, /Phase 3 live-agent benchmark KPI report/)
  assert.match(markdown, /Agent Matrix/)
  assert.match(markdown, /Runtime family.*CLI process.*Model provider/)
  assert.match(markdown, /Scenario Matrix/)
  assert.match(markdown, /S4.*Stale binding recovery/)
  assert.match(markdown, /Antigravity runtime capacity/)
  assert.match(markdown, /Production Codorq state untouched/)
})

function assertScenarioHasKpi(
  pack: ReturnType<typeof createPhase3RealAgentScenarioPack>,
  scenarioId: string,
  kpi: string
): void {
  const scenario = pack.scenarios.find((candidate) => candidate.id === scenarioId)
  assert.ok(scenario, `expected scenario ${scenarioId}`)
  assert.ok(scenario.kpis.includes(kpi as never), `expected ${scenarioId} to include ${kpi}`)
}
