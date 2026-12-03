import type { SimulationRunResult, SimulationTaskStatus } from './simulation.js'
import { REAL_TERMINAL_HARNESS_METRIC_CATALOG } from './real-terminal-harness.js'

export interface SimulationInvariantOptions {
  expectComplete?: boolean
}

export interface SimulationInvariantFailure {
  code: 'simulation_stalled' | 'wrong_role_assignment' | 'expected_completion_not_met'
  message: string
}

export interface SimulationReleaseGateCoverage {
  runnerMode: 'fake_in_memory'
  coverageMode: 'fake_in_memory_simulation'
  validates: string[]
  outOfScope: string[]
  invariantChecks: Array<{
    code: SimulationInvariantFailure['code']
    status: 'pass' | 'fail'
    failureCount: number
  }>
}

export interface SimulationRunReport {
  ok: boolean
  scenarioId: string
  seed: number
  mode: 'in_memory'
  coverage: SimulationReleaseGateCoverage
  simulationRunId?: string
  completed: boolean
  stalled: boolean
  invariantFailures: SimulationInvariantFailure[]
  kpis: SimulationRunResult['kpis']
  // Additive: existing JSON consumers keep every field they had.
  kpiContract: readonly SimulationKpiContractRow[]
  tasks: SimulationRunResult['tasks']
  events: SimulationRunResult['events']
}

/**
 * The phase-3 KPI contract from docs/plans/SIMULATION_PHASE3_REAL_TERMINAL_SCENARIOS.md, rendered
 * identically by fake and real runs so the comparable/non-comparable split is explicit in output
 * rather than left to the reader (task 7ae47ee1).
 *
 * Two deliberate shapes here:
 * - `pendingRealMetrics` names metrics the contract requires but `real-terminal-harness.ts` does
 *   not implement yet. The design doc calls these out as follow-ups precisely so they are "not
 *   silently dropped", so they render as an explicit gap rather than an empty cell.
 * - `realMetrics` holds only ids that exist in REAL_TERMINAL_HARNESS_METRIC_CATALOG, which
 *   assertKpiContractMetricsExist verifies. A renamed catalog id must break the build rather than
 *   leave the table quietly pointing at a metric nobody emits.
 */
export type SimulationKpiComparability = 'yes' | 'count-comparable' | 'no'

export interface SimulationKpiContractRow {
  contractKpi: string
  fakeFields: string[]
  /** Ids from REAL_TERMINAL_HARNESS_METRIC_CATALOG. Validated by assertKpiContractMetricsExist. */
  realMetrics: string[]
  /**
   * Implemented fields on RealTerminalHarnessMetricsReport that are not catalog metrics. They are
   * real and populated, so marking them "not implemented" alongside the genuine gaps would be
   * wrong — the two categories are rendered differently on purpose.
   */
  realReportFields: string[]
  /** Required by the contract but not implemented anywhere yet; rendered as an explicit gap. */
  pendingRealMetrics: string[]
  comparability: SimulationKpiComparability
  note?: string
}

export const SIMULATION_KPI_CONTRACT: readonly SimulationKpiContractRow[] = [
  {
    contractKpi: 'time-to-next-task',
    fakeFields: ['averageDispatchLatency', 'queueWaitByStatus'],
    realMetrics: ['checkin_latency_ms', 'task_transition_latency_ms'],
    realReportFields: [],
    pendingRealMetrics: [],
    comparability: 'no',
    note: 'wall-clock in real mode, simulated ticks in fake mode'
  },
  {
    contractKpi: 'idle-agent minutes',
    fakeFields: ['idleAgentMinutes', 'agentUtilization[].idleTime'],
    realMetrics: [],
    realReportFields: [],
    pendingRealMetrics: [],
    comparability: 'no',
    note: 'real mode derives this from latency summaries, not a direct counter'
  },
  {
    contractKpi: 'operator interventions',
    fakeFields: [],
    realMetrics: [],
    realReportFields: [],
    pendingRealMetrics: ['operator-intervention count'],
    comparability: 'no',
    note: 'no operator exists in fake mode'
  },
  {
    contractKpi: 'misroutes',
    fakeFields: ['wrongRoleAssignments', 'noAssignmentCount', 'invalidPinsCleared'],
    realMetrics: ['handoff_integrity'],
    realReportFields: ['wrongRoleClaimCount'],
    pendingRealMetrics: [],
    comparability: 'count-comparable'
  },
  {
    contractKpi: 'SoD fallback use',
    fakeFields: ['sodFallbacks'],
    realMetrics: [],
    realReportFields: [],
    pendingRealMetrics: ['SoD-fallback metric'],
    comparability: 'count-comparable'
  },
  {
    contractKpi: 'wake success',
    fakeFields: ['wakeAttempts', 'wakeRefusals', 'wakeSkips', 'leadWakeCount'],
    realMetrics: ['wake_attempts'],
    realReportFields: [],
    pendingRealMetrics: [],
    comparability: 'yes'
  },
  {
    contractKpi: 'stale rebind success',
    fakeFields: ['staleRecoveryCount', 'duplicateAssignmentCount'],
    realMetrics: ['pane_ids', 'title_changes'],
    realReportFields: [],
    pendingRealMetrics: ['stale-rebind metric'],
    comparability: 'count-comparable',
    note: 'partial in real mode via pane/title evidence until the dedicated metric exists'
  },
  {
    contractKpi: 'throughput',
    fakeFields: ['tasksCompleted', 'makespan', 'averageUtilization'],
    realMetrics: [],
    realReportFields: ['completionLatencyMs'],
    pendingRealMetrics: [],
    comparability: 'count-comparable',
    note: 'real mode compares tasks done against the completion latency summary'
  }
] as const

/**
 * Fails loudly if the contract references a real-terminal metric id the harness catalog does not
 * define. Exported so a test can assert it without a report run.
 */
export function assertKpiContractMetricsExist(): void {
  const known = new Set(REAL_TERMINAL_HARNESS_METRIC_CATALOG.map((metric) => metric.id))
  const unknown = SIMULATION_KPI_CONTRACT
    .flatMap((row) => row.realMetrics.map((metric) => ({ row: row.contractKpi, metric })))
    .filter((entry) => !known.has(entry.metric))
  if (unknown.length > 0) {
    const detail = unknown.map((entry) => `${entry.row} -> ${entry.metric}`).join(', ')
    throw new Error(`KPI contract references real-terminal metrics missing from the catalog: ${detail}`)
  }
}

export function buildSimulationRunReport(
  result: SimulationRunResult,
  options: SimulationInvariantOptions & {
    simulationRunId?: string
  } = {}
): SimulationRunReport {
  const invariantFailures = evaluateSimulationInvariants(result, options)
  return {
    ok: invariantFailures.length === 0,
    scenarioId: result.scenario.id || 'simulation-scenario',
    seed: result.scenario.seed,
    mode: 'in_memory',
    coverage: buildReleaseGateCoverage(invariantFailures),
    simulationRunId: options.simulationRunId,
    completed: result.completed,
    stalled: result.stalled,
    invariantFailures,
    kpis: result.kpis,
    kpiContract: SIMULATION_KPI_CONTRACT,
    tasks: result.tasks,
    events: result.events
  }
}

export function evaluateSimulationInvariants(
  result: SimulationRunResult,
  options: SimulationInvariantOptions = {}
): SimulationInvariantFailure[] {
  const failures: SimulationInvariantFailure[] = []
  if (result.stalled) {
    failures.push({
      code: 'simulation_stalled',
      message: 'Simulation stalled with no runnable tasks and no active work.'
    })
  }
  if (result.kpis.wrongRoleAssignments > 0) {
    failures.push({
      code: 'wrong_role_assignment',
      message: `Simulation recorded ${result.kpis.wrongRoleAssignments} wrong-role assignment(s).`
    })
  }
  if (options.expectComplete && !result.completed) {
    const unfinished = result.tasks
      .filter((task) => task.status !== 'done' && task.status !== 'cancelled')
      .map((task) => `${formatTaskReference(task)}:${task.status}`)
    failures.push({
      code: 'expected_completion_not_met',
      message: `Scenario expected completion but ${unfinished.length} task(s) remained unfinished: ${unfinished.join(', ') || 'none'}`
    })
  }
  return failures
}

export function renderSimulationMarkdownReport(report: SimulationRunReport): string {
  const lines: string[] = []
  lines.push(`# Simulation Report: ${report.scenarioId}`)
  lines.push('')
  lines.push(`- Mode: ${report.mode}`)
  lines.push(`- Coverage mode: ${report.coverage.coverageMode}`)
  lines.push(`- Seed: ${report.seed}`)
  if (report.simulationRunId) lines.push(`- Simulation run ID: ${report.simulationRunId}`)
  lines.push(`- Result: ${report.ok ? 'pass' : 'fail'}`)
  lines.push(`- Completed: ${report.completed ? 'yes' : 'no'}`)
  lines.push(`- Stalled: ${report.stalled ? 'yes' : 'no'}`)
  lines.push(`- Makespan: ${report.kpis.makespan}`)
  lines.push(`- Total simulated time: ${report.kpis.totalSimulatedTime}`)
  lines.push(`- Tasks completed: ${report.kpis.tasksCompleted}/${report.tasks.length}`)
  lines.push(`- Average utilization: ${formatPercent(report.kpis.averageUtilization)}`)
  lines.push(`- Idle agent minutes: ${formatNumber(report.kpis.idleAgentMinutes)}`)
  lines.push(`- Stalled stage count: ${report.kpis.stalledStageCount}`)
  lines.push(`- Wake attempts/refusals/skips: ${report.kpis.wakeAttempts}/${report.kpis.wakeRefusals}/${report.kpis.wakeSkips}`)
  lines.push(`- Lead wakes: ${report.kpis.leadWakeCount}`)
  lines.push(`- Lead action reasons: ${formatReasonCounts(report.kpis.leadActionReasons)}`)
  lines.push(`- Wrong/no assignments: ${report.kpis.wrongRoleAssignments}/${report.kpis.noAssignmentCount}`)
  lines.push(`- Lead interventions: ${report.kpis.leadInterventions}`)
  lines.push(`- SoD fallbacks: ${report.kpis.sodFallbacks}`)
  lines.push(`- Rework loops: ${report.kpis.reworkLoops}`)
  lines.push('')

  lines.push('## Release Gate Coverage')
  lines.push('')
  lines.push(`- Runner mode: ${report.coverage.runnerMode}`)
  lines.push(`- Coverage mode: ${report.coverage.coverageMode}`)
  lines.push('- Validates:')
  for (const item of report.coverage.validates) {
    lines.push(`  - ${item}`)
  }
  lines.push('- Out of scope:')
  for (const item of report.coverage.outOfScope) {
    lines.push(`  - ${item}`)
  }
  lines.push('- Invariant checks:')
  for (const check of report.coverage.invariantChecks) {
    lines.push(`  - ${check.code}: ${check.status}${check.failureCount > 0 ? ` (${check.failureCount})` : ''}`)
  }
  lines.push('')

  if (report.invariantFailures.length > 0) {
    lines.push('## Invariant Failures')
    lines.push('')
    for (const failure of report.invariantFailures) {
      lines.push(`- ${failure.code}: ${failure.message}`)
    }
    lines.push('')
  }

  lines.push('## KPI Contract')
  lines.push('')
  lines.push('Fake and real runs render this same table so the comparable split is explicit.')
  lines.push('')
  lines.push('| Contract KPI | Fake-agent field | Real-terminal metric | Comparable |')
  lines.push('| --- | --- | --- | --- |')
  for (const row of report.kpiContract) {
    lines.push(
      `| ${row.contractKpi} | ${formatContractCell(row.fakeFields, [], [])} | ` +
      `${formatContractCell(row.realMetrics, row.realReportFields, row.pendingRealMetrics)} | ` +
      `${formatComparability(row)} |`
    )
  }
  lines.push('')

  lines.push('## Queue Wait')
  lines.push('')
  const queueRows = Object.entries(report.kpis.queueWaitByStatus)
  if (queueRows.length === 0) {
    lines.push('- No queued work was claimed.')
  } else {
    for (const [status, wait] of queueRows) {
      lines.push(`- ${status}: count ${wait.count}, avg ${formatNumber(wait.average)}, max ${formatNumber(wait.max)}`)
    }
  }
  lines.push('')

  lines.push('## Agent Utilization')
  lines.push('')
  for (const [agentId, kpi] of Object.entries(report.kpis.agentUtilization)) {
    lines.push(`- ${agentId}: ${formatPercent(kpi.utilization)} utilization, busy ${formatNumber(kpi.busyTime)}, idle ${formatNumber(kpi.idleTime)}, stages ${kpi.completedStages}`)
  }
  lines.push('')

  lines.push('## Final Task Status')
  lines.push('')
  for (const task of report.tasks) {
    lines.push(`- ${formatTaskReference(task)}: ${task.status}${formatTaskActors(task)}`)
  }
  lines.push('')
  lines.push(`Raw events are included in the JSON report (${report.events.length} events).`)
  lines.push('')
  return `${lines.join('\n')}\n`
}

// A gap is rendered, never dropped: an absent field shows as an em dash and a contract-required
// metric the harness has not implemented shows as "not implemented", so a reader can tell
// "nothing to measure here" from "we owe this metric" (test plan: missing or mode-specific
// metrics must render explicitly rather than disappearing).
function formatContractCell(catalogMetrics: string[], reportFields: string[], pending: string[]): string {
  const parts = [
    ...catalogMetrics.map((value) => `\`${value}\``),
    ...reportFields.map((value) => `\`${value}\` (report field)`),
    ...pending.map((value) => `${value} (not implemented)`)
  ]
  return parts.length > 0 ? parts.join(', ') : '—'
}

function formatComparability(row: SimulationKpiContractRow): string {
  return row.note ? `${row.comparability} — ${row.note}` : row.comparability
}

function buildReleaseGateCoverage(failures: SimulationInvariantFailure[]): SimulationReleaseGateCoverage {
  const failureCounts = failures.reduce<Record<string, number>>((acc, failure) => {
    acc[failure.code] = (acc[failure.code] || 0) + 1
    return acc
  }, {})
  const invariantCodes: SimulationInvariantFailure['code'][] = [
    'simulation_stalled',
    'wrong_role_assignment',
    'expected_completion_not_met'
  ]
  return {
    runnerMode: 'fake_in_memory',
    coverageMode: 'fake_in_memory_simulation',
    validates: [
      'scenario parsing and deterministic fake-agent scheduling',
      'task status progression, role eligibility, queue wait KPIs, wake counters, and invariant checks',
      'non-mutating report generation without production workspace writes'
    ],
    outOfScope: [
      'real terminal pane creation, prompt delivery, Enter submission, and live agent LLM behavior',
      'memory-fixture retrieval quality; use memory benchmark reports for seeded-memory coverage',
      'persistent workspace mutation or live Codorq task/finding/QA writes'
    ],
    invariantChecks: invariantCodes.map((code) => {
      const failureCount = failureCounts[code] || 0
      return {
        code,
        status: failureCount === 0 ? 'pass' : 'fail',
        failureCount
      }
    })
  }
}

function formatTaskReference(task: { id: string; title?: string }): string {
  const title = task.title?.trim()
  if (!title || title === task.id) return task.id
  return `${title} (${task.id})`
}

export function simulationReportFileStem(scenarioId: string): string {
  const normalized = scenarioId.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return normalized || 'simulation-report'
}

function formatTaskActors(task: {
  status: SimulationTaskStatus
  implementerAgentId?: string
  reviewerAgentId?: string
  qaAgentId?: string
}): string {
  const actors = [
    task.implementerAgentId ? `impl=${task.implementerAgentId}` : '',
    task.reviewerAgentId ? `review=${task.reviewerAgentId}` : '',
    task.qaAgentId ? `qa=${task.qaAgentId}` : ''
  ].filter(Boolean)
  return actors.length > 0 ? ` (${actors.join(', ')})` : ''
}

function formatPercent(value: number): string {
  return `${formatNumber(value * 100)}%`
}

function formatReasonCounts(reasons: Record<string, number>): string {
  const entries = Object.entries(reasons).sort(([left], [right]) => left.localeCompare(right))
  if (entries.length === 0) return 'none'
  return entries.map(([reason, count]) => `${reason}=${count}`).join(', ')
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}
