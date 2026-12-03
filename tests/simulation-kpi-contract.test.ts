// Coverage for task 7ae47ee1: fake and real runs must render one explicit KPI contract table, and
// the comparable / non-comparable split must be visible in the output rather than inferred.
import test from 'node:test'
import assert from 'node:assert/strict'
import { partialRecord } from './support/partial-shape.js'
import { runSimulationScenario } from '../src/benchmark/simulation.js'
import type { SimulationScenario } from '../src/benchmark/simulation.js'
import {
  SIMULATION_KPI_CONTRACT,
  assertKpiContractMetricsExist,
  buildSimulationRunReport,
  renderSimulationMarkdownReport
} from '../src/benchmark/simulation-report.js'
import { REAL_TERMINAL_HARNESS_METRIC_CATALOG } from '../src/benchmark/real-terminal-harness.js'

function scenario(): SimulationScenario {
  return partialRecord<SimulationScenario>({
    id: 'kpi-contract-scenario',
    seed: 7,
    agents: [
      { id: 'dev-1', family: 'codex', model: 'fake-dev', roles: ['dev'], tier: 4, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 3, maxParallel: 1 },
      { id: 'qa-1', family: 'codex', model: 'fake-qa', roles: ['qa'], tier: 3, maxParallel: 1 }
    ],
    sprints: [{
      id: 'sprint-1',
      tasks: [{
        id: 'task-a', title: 'Build API', status: 'ready', priority: 1, complexity: 2,
        requiredRoles: ['dev'], dependencies: [],
        estimatedDurations: { implementation: 3, review: 1, qa: 1 },
        failureRates: { implementation: 0, review: 0, qa: 0 }, reworkLimit: 0
      }]
    }],
    options: { allowSodRelaxation: false, maxIterations: 1000 }
  })
}

function report() {
  return buildSimulationRunReport(runSimulationScenario(scenario()))
}

test('every real-terminal metric the contract names exists in the harness catalog', () => {
  // The guard that stops the table drifting from the metric names actually emitted. If a catalog
  // id is renamed, this fails instead of the table quietly pointing at a metric nobody produces.
  assert.doesNotThrow(() => assertKpiContractMetricsExist())

  const known = new Set(REAL_TERMINAL_HARNESS_METRIC_CATALOG.map((metric) => metric.id))
  for (const row of SIMULATION_KPI_CONTRACT) {
    for (const metric of row.realMetrics) {
      assert.ok(known.has(metric), `${row.contractKpi} names unknown real metric ${metric}`)
    }
  }
})

test('the contract covers every KPI the phase-3 design doc specifies', () => {
  assert.deepEqual(
    SIMULATION_KPI_CONTRACT.map((row) => row.contractKpi),
    [
      'time-to-next-task',
      'idle-agent minutes',
      'operator interventions',
      'misroutes',
      'SoD fallback use',
      'wake success',
      'stale rebind success',
      'throughput'
    ]
  )
})

test('the report carries the contract in JSON without disturbing existing fields', () => {
  const built = report()
  assert.equal(built.kpiContract.length, 8)
  // Backwards compatibility: the fields consumers already read are untouched.
  for (const field of ['ok', 'scenarioId', 'seed', 'mode', 'coverage', 'kpis', 'tasks', 'events']) {
    assert.ok(field in built, `pre-existing report field ${field} must remain`)
  }
})

test('markdown renders one contract table with a row per contract KPI', () => {
  const markdown = renderSimulationMarkdownReport(report())
  assert.match(markdown, /## KPI Contract/)
  assert.match(markdown, /\| Contract KPI \| Fake-agent field \| Real-terminal metric \| Comparable \|/)
  for (const row of SIMULATION_KPI_CONTRACT) {
    assert.ok(markdown.includes(`| ${row.contractKpi} |`), `missing row for ${row.contractKpi}`)
  }
})

test('a KPI with no fake-mode counterpart renders an explicit gap rather than an empty cell', () => {
  const markdown = renderSimulationMarkdownReport(report())
  const line = markdown.split('\n').find((entry) => entry.startsWith('| operator interventions |'))
  assert.ok(line, 'operator interventions row must be rendered')
  // No operator exists in fake mode and the real metric is a known follow-up: both halves must be
  // visible, so the reader can tell "nothing to measure" from "we owe this metric".
  assert.match(line!, /—/)
  assert.match(line!, /operator-intervention count \(not implemented\)/)
})

test('contract-required metrics the harness has not implemented are marked, not dropped', () => {
  const markdown = renderSimulationMarkdownReport(report())
  for (const pending of ['SoD-fallback metric', 'stale-rebind metric']) {
    assert.ok(markdown.includes(`${pending} (not implemented)`), `${pending} must render as an explicit gap`)
  }
})

test('mode-specific wall-clock KPIs are marked non-comparable with the reason', () => {
  const markdown = renderSimulationMarkdownReport(report())
  const line = markdown.split('\n').find((entry) => entry.startsWith('| time-to-next-task |'))
  assert.ok(line, 'time-to-next-task row must be rendered')
  assert.match(line!, /\| no — wall-clock in real mode, simulated ticks in fake mode \|/)

  const wake = markdown.split('\n').find((entry) => entry.startsWith('| wake success |'))
  assert.match(wake!, /\| yes \|/, 'the one fully comparable KPI must read plainly as yes')
})

test('markdown output is deterministic across renders', () => {
  assert.equal(renderSimulationMarkdownReport(report()), renderSimulationMarkdownReport(report()))
})

test('an implemented metrics-report field is distinguished from a genuine gap', () => {
  // wrongRoleClaimCount and completionLatencyMs exist on RealTerminalHarnessMetricsReport; they are
  // simply not catalog metrics. Rendering them as "not implemented" beside the real follow-up gaps
  // would tell the reader we owe work we do not owe.
  const markdown = renderSimulationMarkdownReport(report())
  const misroutes = markdown.split('\n').find((entry) => entry.startsWith('| misroutes |'))
  assert.match(misroutes!, /`wrongRoleClaimCount` \(report field\)/)
  assert.doesNotMatch(misroutes!, /wrongRoleClaimCount[^|]*not implemented/)

  const throughput = markdown.split('\n').find((entry) => entry.startsWith('| throughput |'))
  assert.match(throughput!, /`completionLatencyMs` \(report field\)/)
})
