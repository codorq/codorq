import {
  runSimulationScenario,
  type SimulationEvent,
  type SimulationKpis,
  type SimulationRunResult,
  type SimulationScenario,
  type SimulationTaskStatus
} from '../simulation.js'

export const STAGE_BACKLOG_WAKE_REGRESSION_ID = 'release-critical-stage-backlog-wake-regression'
export const STAGE_BACKLOG_WAKE_COOLDOWN_MS = 1

export interface StageBacklogWakeScenarioOptions {
  stageBacklogWakesEnabled?: boolean
}

export interface StageBacklogWakeReport {
  scenarioId: string
  completed: boolean
  stalled: boolean
  stageBacklog: Record<string, number>
  queueWaitByStatus: SimulationKpis['queueWaitByStatus']
  idleTimeByAgent: Record<string, number>
  averageUtilization: number
  idleAgentMinutes: number
  stalledStageCount: number
  wakeAttempts: number
  wakeRefusals: number
  wakeSkips: number
  leadWakeCount: number
  leadActionReasons: Record<string, number>
  noAssignmentCount: number
  leadInterventions: number
}

export function createStageBacklogWakeRegressionScenario(
  options: StageBacklogWakeScenarioOptions = {}
): SimulationScenario {
  const stageBacklogWakesEnabled = options.stageBacklogWakesEnabled ?? true
  return {
    id: STAGE_BACKLOG_WAKE_REGRESSION_ID,
    seed: 20260623,
    agents: [
      { id: 'dev-1', family: 'codex', model: 'fake-dev', roles: ['dev'], tier: 4, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 3, maxParallel: 1 },
      { id: 'qa-1', family: 'codex', model: 'fake-qa', roles: ['qa'], tier: 3, maxParallel: 1 },
      { id: 'lead-1', family: 'claude', model: 'fake-lead', roles: ['lead'], tier: 4, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'release-critical-stage-backlog-sprint',
        title: 'Release-critical stage-backlog wake regression',
        tasks: [
          {
            id: 'stage-backlog-api',
            title: 'Implement release-critical API behavior',
            status: 'ready',
            priority: 0,
            complexity: 3,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 3, review: 2, qa: 1, rework: 2 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          },
          {
            id: 'stage-backlog-ui',
            title: 'Wire release-critical UI behavior',
            status: 'ready',
            priority: 0,
            complexity: 2,
            requiredRoles: ['dev'],
            dependencies: ['stage-backlog-api'],
            estimatedDurations: { implementation: 2, review: 1, qa: 1, rework: 1 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          }
        ]
      }
    ],
    options: {
      allowSodRelaxation: false,
      stageBacklogWakesEnabled,
      maxIterations: 1000
    }
  }
}

export function runStageBacklogWakeRegressionScenario(
  options: StageBacklogWakeScenarioOptions = {}
): { scenario: SimulationScenario; result: SimulationRunResult; report: StageBacklogWakeReport } {
  const scenario = createStageBacklogWakeRegressionScenario(options)
  const result = runSimulationScenario(scenario)
  return {
    scenario,
    result,
    report: buildStageBacklogWakeReport(result)
  }
}

export function buildStageBacklogWakeReport(result: SimulationRunResult): StageBacklogWakeReport {
  return {
    scenarioId: result.scenario.id || STAGE_BACKLOG_WAKE_REGRESSION_ID,
    completed: result.completed,
    stalled: result.stalled,
    stageBacklog: countStageBacklog(result.tasks.map((task) => task.status)),
    queueWaitByStatus: result.kpis.queueWaitByStatus,
    idleTimeByAgent: Object.fromEntries(
      Object.entries(result.kpis.agentUtilization).map(([agentId, kpi]) => [agentId, kpi.idleTime])
    ),
    averageUtilization: result.kpis.averageUtilization,
    idleAgentMinutes: result.kpis.idleAgentMinutes,
    stalledStageCount: result.kpis.stalledStageCount,
    wakeAttempts: result.kpis.wakeAttempts,
    wakeRefusals: result.kpis.wakeRefusals,
    wakeSkips: result.kpis.wakeSkips,
    leadWakeCount: result.kpis.leadWakeCount,
    leadActionReasons: result.kpis.leadActionReasons,
    noAssignmentCount: result.kpis.noAssignmentCount,
    leadInterventions: result.kpis.leadInterventions
  }
}

export function findFirstStageClaim(
  events: SimulationEvent[],
  taskId: string,
  fromStatus: 'ready_for_review' | 'ready_for_qa'
): SimulationEvent | undefined {
  return events.find((event) =>
    event.type === 'task_claimed' &&
    event.taskId === taskId &&
    event.fromStatus === fromStatus
  )
}

export function findFirstStageReady(
  events: SimulationEvent[],
  taskId: string,
  toStatus: 'ready_for_review' | 'ready_for_qa'
): SimulationEvent | undefined {
  return events.find((event) =>
    event.taskId === taskId &&
    event.toStatus === toStatus &&
    (event.type === 'task_completed' || event.type === 'task_released')
  )
}

function countStageBacklog(statuses: SimulationTaskStatus[]): Record<string, number> {
  const out: Record<string, number> = {
    ready_for_review: 0,
    ready_for_qa: 0
  }
  for (const status of statuses) {
    if (status === 'ready_for_review' || status === 'ready_for_qa') {
      out[status] += 1
    }
  }
  return out
}
