import {
  runSimulationScenario,
  type SimulationEvent,
  type SimulationQueueWaitSummary,
  type SimulationRunResult,
  type SimulationScenario
} from '../simulation.js'

export const PHASE3_S1_SIMULATION_SCENARIO_ID = 'phase3-s1-low-backlog-replenishment'
export const PHASE3_S3_SIMULATION_SCENARIO_ID = 'phase3-s3-review-qa-bottleneck'
export const PHASE3_S5_SIMULATION_SCENARIO_ID = 'phase3-s5-qa-fail-rework-loop'
export const PHASE3_S7_SIMULATION_SCENARIO_ID = 'phase3-s7-service-refactor-coordination'

export type Phase3SimulationPlanRef = 'S1' | 'S3' | 'S5' | 'S7'

export type Phase3LowBacklogVariant = 'replenished' | 'exhausted'
export type Phase3ReviewQaBottleneckVariant = 'strict_sod' | 'audited_relaxation'
export type Phase3ReworkLoopVariant = 'single_cycle' | 'repeated_cycles'
export type Phase3ServiceRefactorVariant = 'serialized_slices' | 'unpartitioned_slices'

export interface Phase3SimulationReportBase {
  scenarioId: string
  planRef: Phase3SimulationPlanRef
  variant: string
  mode: 'fake_agent_simulation'
  completed: boolean
  stalled: boolean
  makespan: number
  tasksCompleted: number
  averageUtilization: number
  idleAgentMinutes: number
  stalledStageCount: number
  averageDispatchLatency: number
  queueWaitByStatus: Record<string, SimulationQueueWaitSummary>
  wakeAttempts: number
  wakeRefusals: number
  wakeSkips: number
  leadWakeCount: number
  leadInterventions: number
  leadActionReasons: Record<string, number>
  sodFallbacks: number
  wrongRoleAssignments: number
  noAssignmentCount: number
  invalidPinsCleared: number
  reworkLoops: number
  staleRecoveryCount: number
  duplicateAssignmentCount: number
}

export interface Phase3LowBacklogReport extends Phase3SimulationReportBase {
  planRef: 'S1'
  variant: Phase3LowBacklogVariant
  backlogExhausted: boolean
  starvationEscalations: number
  replenishmentClaimed: string[]
}

export interface Phase3ReviewQaBottleneckReport extends Phase3SimulationReportBase {
  planRef: 'S3'
  variant: Phase3ReviewQaBottleneckVariant
  qaCapacityHolds: number
  qaHoldReasons: string[]
  sodRelaxationAllowed: boolean
}

export interface Phase3ReworkLoopReport extends Phase3SimulationReportBase {
  planRef: 'S5'
  variant: Phase3ReworkLoopVariant
  qaFailureCycles: number
  reviewClaimsAfterFirstQaFailure: number
  qaPassRecordedBeforeDone: boolean
  reworkLimit: number
}

export interface Phase3HotFileInterval {
  taskId: string
  agentId?: string
  start: number
  end: number
}

export interface Phase3ServiceRefactorReport extends Phase3SimulationReportBase {
  planRef: 'S7'
  variant: Phase3ServiceRefactorVariant
  hotFileTaskIds: string[]
  hotFileIntervals: Phase3HotFileInterval[]
  concurrentHotFileClaims: number
}

interface Phase3ScenarioRun<TReport> {
  scenario: SimulationScenario
  result: SimulationRunResult
  report: TReport
}

// S1: low executable backlog vs a backlog that cannot be replenished by any live role.
export function createPhase3LowBacklogScenario(
  variant: Phase3LowBacklogVariant = 'replenished'
): SimulationScenario {
  const replenished = variant === 'replenished'
  return {
    id: PHASE3_S1_SIMULATION_SCENARIO_ID,
    seed: 20260803,
    agents: [
      // The exhausted variant needs one role the live roster genuinely cannot satisfy. Since
      // task 87c39fef the `dev` umbrella satisfies every *_dev specialisation, so a `dev`
      // implementer would pick the residue task up and the variant would simply complete —
      // which is what it did when this scenario was integrated onto current main. Specialists
      // stay orthogonal to each other, so a backend_dev implementer is the narrowest roster
      // that keeps "no live role can execute this" true under the current model. The
      // replenished variant keeps its generalist, because its point is a queue that flows.
      replenished
        ? { id: 'dev-1', family: 'codex', model: 'fake-dev', roles: ['dev'], tier: 4, maxParallel: 1 }
        : { id: 'dev-1', family: 'codex', model: 'fake-dev', roles: ['backend_dev'], tier: 4, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 4, maxParallel: 1 },
      { id: 'qa-1', family: 'codex', model: 'fake-qa', roles: ['qa'], tier: 4, maxParallel: 1 },
      { id: 'lead-1', family: 'claude', model: 'fake-lead', roles: ['lead'], tier: 4, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'phase3-s1-sprint',
        title: 'Low backlog and ready-queue exhaustion',
        tasks: replenished
          ? [
            {
              id: 's1-seed-task',
              title: 'Last remaining executable dev task',
              status: 'ready',
              priority: 1,
              complexity: 2,
              requiredRoles: ['dev'],
              dependencies: [],
              estimatedDurations: { implementation: 10, review: 3, qa: 2 },
              failureRates: { implementation: 0, review: 0, qa: 0 },
              reworkLimit: 0
            },
            {
              id: 's1-replenished-followup',
              title: 'Lead-promoted follow-up task keeping the queue executable',
              status: 'ready',
              priority: 2,
              complexity: 2,
              requiredRoles: ['dev'],
              dependencies: ['s1-seed-task'],
              estimatedDurations: { implementation: 8, review: 3, qa: 2 },
              failureRates: { implementation: 0, review: 0, qa: 0 },
              reworkLimit: 0
            }
          ]
          : [
            {
              id: 's1-long-running-task',
              title: 'Long-running implementation draining the executable backlog',
              status: 'ready',
              priority: 1,
              complexity: 4,
              requiredRoles: ['backend_dev'],
              dependencies: [],
              estimatedDurations: { implementation: 60, review: 3, qa: 2 },
              failureRates: { implementation: 0, review: 0, qa: 0 },
              reworkLimit: 0
            },
            {
              id: 's1-unexecutable-residue',
              title: 'Residue task requiring a role no live agent holds',
              status: 'ready',
              priority: 2,
              complexity: 2,
              requiredRoles: ['docs_dev'],
              dependencies: [],
              estimatedDurations: { implementation: 5, review: 2, qa: 1 },
              failureRates: { implementation: 0, review: 0, qa: 0 },
              reworkLimit: 0
            }
          ]
      }
    ],
    options: {
      allowSodRelaxation: false,
      stageBacklogWakesEnabled: true,
      starvationTtlMs: 40,
      maxIterations: 1000
    }
  }
}

export function runPhase3LowBacklogScenario(
  variant: Phase3LowBacklogVariant = 'replenished'
): Phase3ScenarioRun<Phase3LowBacklogReport> {
  const scenario = createPhase3LowBacklogScenario(variant)
  const result = runSimulationScenario(scenario)
  return { scenario, result, report: buildPhase3LowBacklogReport(result, variant) }
}

export function buildPhase3LowBacklogReport(
  result: SimulationRunResult,
  variant: Phase3LowBacklogVariant
): Phase3LowBacklogReport {
  return {
    ...buildPhase3SimulationReportBase(result, {
      scenarioId: PHASE3_S1_SIMULATION_SCENARIO_ID,
      planRef: 'S1',
      variant
    }),
    planRef: 'S1',
    variant,
    backlogExhausted: result.stalled,
    starvationEscalations: result.kpis.leadActionReasons.escalate_to_lead || 0,
    replenishmentClaimed: result.events
      .filter((event) => event.type === 'task_claimed' && event.fromStatus === 'ready')
      .map((event) => event.taskId || '')
      .filter((taskId) => taskId.length > 0)
  }
}

// S3: the only QA-capable agent is the implementer, so QA capacity depends on the SoD decision.
export function createPhase3ReviewQaBottleneckScenario(
  variant: Phase3ReviewQaBottleneckVariant = 'strict_sod'
): SimulationScenario {
  return {
    id: PHASE3_S3_SIMULATION_SCENARIO_ID,
    seed: 20260803,
    agents: [
      { id: 'dev-qa-1', family: 'codex', model: 'fake-dev-qa', roles: ['dev', 'qa'], tier: 4, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 4, maxParallel: 1 },
      { id: 'lead-1', family: 'claude', model: 'fake-lead', roles: ['lead'], tier: 4, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'phase3-s3-sprint',
        title: 'Review/QA bottleneck with a single stage-capable agent',
        tasks: [
          {
            id: 's3-bottleneck-task',
            title: 'Task whose only QA-capable agent is its own implementer',
            status: 'ready',
            priority: 1,
            complexity: 3,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 10, review: 4, qa: 3 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          }
        ]
      }
    ],
    options: {
      allowSodRelaxation: variant === 'audited_relaxation',
      stageBacklogWakesEnabled: true,
      starvationTtlMs: 500,
      maxIterations: 1000
    }
  }
}

export function runPhase3ReviewQaBottleneckScenario(
  variant: Phase3ReviewQaBottleneckVariant = 'strict_sod'
): Phase3ScenarioRun<Phase3ReviewQaBottleneckReport> {
  const scenario = createPhase3ReviewQaBottleneckScenario(variant)
  const result = runSimulationScenario(scenario)
  return { scenario, result, report: buildPhase3ReviewQaBottleneckReport(result, variant) }
}

export function buildPhase3ReviewQaBottleneckReport(
  result: SimulationRunResult,
  variant: Phase3ReviewQaBottleneckVariant
): Phase3ReviewQaBottleneckReport {
  const qaHolds = result.events.filter((event) =>
    event.type === 'dispatch_held' && event.fromStatus === 'ready_for_qa'
  )
  return {
    ...buildPhase3SimulationReportBase(result, {
      scenarioId: PHASE3_S3_SIMULATION_SCENARIO_ID,
      planRef: 'S3',
      variant
    }),
    planRef: 'S3',
    variant,
    qaCapacityHolds: qaHolds.length,
    qaHoldReasons: Array.from(new Set(qaHolds.map((event) => event.reason || 'unknown'))).sort(),
    sodRelaxationAllowed: result.scenario.options.allowSodRelaxation
  }
}

// S5: a deterministic QA failure must return through implementation and review before QA reruns.
export function createPhase3ReworkLoopScenario(
  variant: Phase3ReworkLoopVariant = 'single_cycle'
): SimulationScenario {
  const singleCycle = variant === 'single_cycle'
  return {
    id: PHASE3_S5_SIMULATION_SCENARIO_ID,
    seed: 20260803,
    agents: [
      { id: 'dev-1', family: 'codex', model: 'fake-dev', roles: ['dev'], tier: 4, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer-1', roles: ['reviewer'], tier: 3, maxParallel: 1 },
      { id: 'reviewer-2', family: 'antigravity', model: 'fake-reviewer-2', roles: ['reviewer'], tier: 3, maxParallel: 1 },
      // A second review and a second QA pass need SoD-clean stage agents; one of each burns out after one cycle.
      { id: 'qa-1', family: 'codex', model: 'fake-qa-1', roles: ['qa'], tier: 3, maxParallel: 1 },
      { id: 'qa-2', family: 'claude', model: 'fake-qa-2', roles: ['qa'], tier: 3, maxParallel: 1 },
      { id: 'lead-1', family: 'claude', model: 'fake-lead', roles: ['lead'], tier: 4, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'phase3-s5-sprint',
        title: 'Failed QA and bounded rework loop',
        tasks: [
          {
            id: 's5-rework-task',
            title: 'Task whose QA pass fails deterministically before it can complete',
            status: 'ready',
            priority: 1,
            complexity: 3,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 10, review: 4, qa: 3, rework: 6 },
            failureRates: { implementation: 0, review: 0, qa: 1 },
            reworkLimit: singleCycle ? 1 : 3
          }
        ]
      }
    ],
    options: {
      // Repeated cycles need an audited relaxation because every reviewer is burned after one pass.
      allowSodRelaxation: !singleCycle,
      stageBacklogWakesEnabled: true,
      starvationTtlMs: 500,
      maxIterations: 1000
    }
  }
}

export function runPhase3ReworkLoopScenario(
  variant: Phase3ReworkLoopVariant = 'single_cycle'
): Phase3ScenarioRun<Phase3ReworkLoopReport> {
  const scenario = createPhase3ReworkLoopScenario(variant)
  const result = runSimulationScenario(scenario)
  return { scenario, result, report: buildPhase3ReworkLoopReport(result, variant) }
}

export function buildPhase3ReworkLoopReport(
  result: SimulationRunResult,
  variant: Phase3ReworkLoopVariant
): Phase3ReworkLoopReport {
  const qaFailures = result.events.filter((event) =>
    event.type === 'task_reworked' && event.toStatus === 'qa_failed'
  )
  const firstQaFailureAt = qaFailures.length > 0 ? qaFailures[0].at : undefined
  const reviewClaimsAfterFirstQaFailure = firstQaFailureAt === undefined
    ? 0
    : result.events.filter((event) =>
      event.type === 'task_claimed' &&
      event.toStatus === 'review_in_progress' &&
      event.at >= firstQaFailureAt
    ).length
  const doneEvent = result.events.find((event) => event.type === 'task_done')
  const qaPassRecordedBeforeDone = doneEvent !== undefined && result.events.some((event) =>
    event.type === 'task_claimed' &&
    event.toStatus === 'qa_in_progress' &&
    event.taskId === doneEvent.taskId &&
    event.at <= doneEvent.at
  )
  const reworkLimit = result.scenario.sprints[0].tasks[0].reworkLimit

  return {
    ...buildPhase3SimulationReportBase(result, {
      scenarioId: PHASE3_S5_SIMULATION_SCENARIO_ID,
      planRef: 'S5',
      variant
    }),
    planRef: 'S5',
    variant,
    qaFailureCycles: qaFailures.length,
    reviewClaimsAfterFirstQaFailure,
    qaPassRecordedBeforeDone,
    reworkLimit
  }
}

// S7: two dev slices against one shared hot file, partitioned by dependency or left unpartitioned.
export const PHASE3_S7_HOT_FILE_TASK_IDS = ['s7-service-slice-1', 's7-service-slice-2']

export function createPhase3ServiceRefactorScenario(
  variant: Phase3ServiceRefactorVariant = 'serialized_slices'
): SimulationScenario {
  const serialized = variant === 'serialized_slices'
  return {
    id: PHASE3_S7_SIMULATION_SCENARIO_ID,
    seed: 20260803,
    agents: [
      { id: 'dev-1', family: 'codex', model: 'fake-dev-1', roles: ['dev'], tier: 4, maxParallel: 1 },
      { id: 'dev-2', family: 'antigravity', model: 'fake-dev-2', roles: ['dev'], tier: 4, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 4, maxParallel: 1 },
      { id: 'qa-1', family: 'codex', model: 'fake-qa', roles: ['qa'], tier: 4, maxParallel: 1 },
      { id: 'lead-1', family: 'claude', model: 'fake-lead', roles: ['lead'], tier: 4, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'phase3-s7-sprint',
        title: 'service.ts refactor slices against one shared hot file',
        tasks: [
          {
            id: 's7-service-slice-1',
            title: 'Extract first service.ts slice',
            status: 'ready',
            priority: 1,
            complexity: 4,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 20, review: 5, qa: 3 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          },
          {
            id: 's7-service-slice-2',
            title: 'Extract second service.ts slice touching the same hot file',
            status: 'ready',
            priority: 1,
            complexity: 4,
            requiredRoles: ['dev'],
            dependencies: serialized ? ['s7-service-slice-1'] : [],
            estimatedDurations: { implementation: 20, review: 5, qa: 3 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          }
        ]
      }
    ],
    options: {
      allowSodRelaxation: false,
      stageBacklogWakesEnabled: true,
      starvationTtlMs: 500,
      maxIterations: 1000
    }
  }
}

export function runPhase3ServiceRefactorScenario(
  variant: Phase3ServiceRefactorVariant = 'serialized_slices'
): Phase3ScenarioRun<Phase3ServiceRefactorReport> {
  const scenario = createPhase3ServiceRefactorScenario(variant)
  const result = runSimulationScenario(scenario)
  return { scenario, result, report: buildPhase3ServiceRefactorReport(result, variant) }
}

export function buildPhase3ServiceRefactorReport(
  result: SimulationRunResult,
  variant: Phase3ServiceRefactorVariant
): Phase3ServiceRefactorReport {
  const hotFileIntervals = collectImplementationIntervals(result.events, PHASE3_S7_HOT_FILE_TASK_IDS)
  return {
    ...buildPhase3SimulationReportBase(result, {
      scenarioId: PHASE3_S7_SIMULATION_SCENARIO_ID,
      planRef: 'S7',
      variant
    }),
    planRef: 'S7',
    variant,
    hotFileTaskIds: [...PHASE3_S7_HOT_FILE_TASK_IDS],
    hotFileIntervals,
    concurrentHotFileClaims: countOverlappingIntervals(hotFileIntervals)
  }
}

export function buildPhase3SimulationReportBase(
  result: SimulationRunResult,
  identity: { scenarioId: string; planRef: Phase3SimulationPlanRef; variant: string }
): Phase3SimulationReportBase {
  const kpis = result.kpis
  return {
    scenarioId: result.scenario.id || identity.scenarioId,
    planRef: identity.planRef,
    variant: identity.variant,
    mode: 'fake_agent_simulation',
    completed: result.completed,
    stalled: result.stalled,
    makespan: kpis.makespan,
    tasksCompleted: kpis.tasksCompleted,
    averageUtilization: kpis.averageUtilization,
    idleAgentMinutes: kpis.idleAgentMinutes,
    stalledStageCount: kpis.stalledStageCount,
    averageDispatchLatency: kpis.averageDispatchLatency,
    queueWaitByStatus: kpis.queueWaitByStatus,
    wakeAttempts: kpis.wakeAttempts,
    wakeRefusals: kpis.wakeRefusals,
    wakeSkips: kpis.wakeSkips,
    leadWakeCount: kpis.leadWakeCount,
    leadInterventions: kpis.leadInterventions,
    leadActionReasons: kpis.leadActionReasons,
    sodFallbacks: kpis.sodFallbacks,
    wrongRoleAssignments: kpis.wrongRoleAssignments,
    noAssignmentCount: kpis.noAssignmentCount,
    invalidPinsCleared: kpis.invalidPinsCleared,
    reworkLoops: kpis.reworkLoops,
    staleRecoveryCount: kpis.staleRecoveryCount,
    duplicateAssignmentCount: kpis.duplicateAssignmentCount
  }
}

/**
 * The fake runner has no shared-file model, so hot-file contention is derived from
 * overlapping implementation intervals in the event log rather than asserted by the dispatcher.
 */
export function collectImplementationIntervals(
  events: SimulationEvent[],
  taskIds: string[]
): Phase3HotFileInterval[] {
  const wanted = new Set(taskIds)
  const intervals: Phase3HotFileInterval[] = []
  for (const event of events) {
    if (event.type !== 'task_claimed' || event.toStatus !== 'in_progress') continue
    if (!event.taskId || !wanted.has(event.taskId)) continue
    const completion = events.find((candidate) =>
      candidate.taskId === event.taskId &&
      candidate.at >= event.at &&
      candidate.fromStatus === 'in_progress' &&
      (candidate.type === 'task_completed' || candidate.type === 'task_reworked' || candidate.type === 'task_done')
    )
    intervals.push({
      taskId: event.taskId,
      agentId: event.agentId,
      start: event.at,
      end: completion ? completion.at : Number.POSITIVE_INFINITY
    })
  }
  return intervals
}

export function countOverlappingIntervals(intervals: Phase3HotFileInterval[]): number {
  let overlaps = 0
  for (let left = 0; left < intervals.length; left += 1) {
    for (let right = left + 1; right < intervals.length; right += 1) {
      const a = intervals[left]
      const b = intervals[right]
      if (a.start < b.end && b.start < a.end) overlaps += 1
    }
  }
  return overlaps
}
