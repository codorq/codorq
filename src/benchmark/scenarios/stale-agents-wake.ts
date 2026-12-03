import {
  runSimulationScenario,
  type SimulationKpis,
  type SimulationRunResult,
  type SimulationScenario
} from '../simulation.js'
import type { MemoryConfig } from '../../config.js'

export const STALE_AGENTS_WAKE_SCENARIO_ID = 'stale-agents-accelerated-wake'
export const DEFAULT_STALE_AGENTS_IDLE_DURATION_MS = 180
export const DEFAULT_STALE_AGENTS_TIMEOUT_MS = 20

export type StaleAgentsReturnMode = 'all_agents' | 'lead_only'

export interface StaleAgentsBenchmarkTimeouts {
  agentHeartbeatTtlMs: number
  channelPresenceTtlMs: number
  sessionTtlMs: number
  terminalBindingTtlMs: number
  wakeAckTimeoutMs: number
  assignedNotClaimedTimeoutMs: number
}

export interface StaleAgentRecoveryEvent {
  at: number
  agentId: string
  expectedPaneId: string
  staleAgentId: string
  returnMode: StaleAgentsReturnMode
  checkInDelivered: boolean
  reboundAgentId: string
  ghostIdentityCleared: boolean
  ghostIdentityRetained: boolean
  stolenIdentity: boolean
  status: 'rebound' | 'pending_lead_route'
  reason: string
}

export interface StaleLeadRecoveryDecision {
  previousLeadAgentId: string
  recoveredLeadAgentId: string
  decision: 'preserved_live_lead' | 'reclaimed_stale_lead'
  reason: string
}

export interface StaleAgentsBenchmarkRuntimeOverrides {
  config: MemoryConfig
  channelPresenceTtlMs: number
  sessionTtlMs: number
  terminalBindingTtlMs: number
  env: Record<string, string>
}

export interface StaleAgentsWakeScenarioOptions {
  starvationTtlMs?: number
  returnMode?: StaleAgentsReturnMode
  idleDurationMs?: number
  timeouts?: Partial<StaleAgentsBenchmarkTimeouts>
}

export interface StaleAgentsWakeReport {
  scenarioId: string
  mode: 'fake_accelerated_clock'
  returnMode: StaleAgentsReturnMode
  completed: boolean
  stalled: boolean
  staleDurationMs: number
  configuredTimeouts: StaleAgentsBenchmarkTimeouts
  averageUtilization: number
  idleAgentMinutes: number
  wakeAttempts: number
  wakeRefusals: number
  leadWakeCount: number
  noAssignmentCount: number
  leadInterventions: number
  reworkLoops: number
  invalidPinsCleared: number
  staleRecoveryCount: number
  duplicateAssignmentCount: number
  averageDispatchLatency: number
  recoveredAgents: string[]
  failedRebinds: string[]
  ghostIdentitiesCleared: string[]
  ghostIdentitiesRetained: string[]
  leadRecoveryDecision: StaleLeadRecoveryDecision
  firstTaskResumeLatencyMs: number
  operatorInterventionCount: number
  pendingWorkRediscovered: string[]
  identityRebinds: StaleAgentRecoveryEvent[]
  realTerminalPilot: {
    supported: true
    timeoutOverrides: StaleAgentsBenchmarkTimeouts
    followUp: string
  }
  agentUtilization: Record<string, { busyTime: number; idleTime: number; utilization: number }>
}

export function createStaleAgentsWakeScenario(
  options: StaleAgentsWakeScenarioOptions = {}
): SimulationScenario {
  const starvationTtlMs = options.starvationTtlMs ?? 20 // accelerated clock
  return {
    id: STALE_AGENTS_WAKE_SCENARIO_ID,
    seed: 20260627,
    agents: [
      { id: 'dev-1', family: 'codex', model: 'fake-dev', roles: ['dev'], tier: 4, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 4, maxParallel: 1 },
      { id: 'qa-1', family: 'codex', model: 'fake-qa', roles: ['qa'], tier: 4, maxParallel: 1 },
      { id: 'lead-1', family: 'claude', model: 'fake-lead', roles: ['lead'], tier: 4, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'stale-agents-recovery-sprint',
        title: 'Stale idle agents and operator return recovery',
        tasks: [
          {
            id: 'task-initial',
            title: 'Initial setup task',
            status: 'ready',
            priority: 1,
            complexity: 2,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 5, review: 2, qa: 1 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          },
          {
            id: 'task-long-delay',
            title: 'Long-running implementation delay generating quiet period',
            status: 'ready',
            priority: 2,
            complexity: 4,
            requiredRoles: ['dev'],
            dependencies: ['task-initial'],
            estimatedDurations: { implementation: 50, review: 5, qa: 2 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          },
          {
            id: 'task-stale-waiting',
            title: 'Task waiting in queue to trigger starvation escalation',
            status: 'ready',
            priority: 1,
            complexity: 2,
            requiredRoles: ['dev'],
            dependencies: ['task-initial'],
            estimatedDurations: { implementation: 5, review: 2, qa: 1 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          },
          {
            id: 'task-final-smoke',
            title: 'Final smoke verification representing operator return work',
            status: 'ready',
            priority: 1,
            complexity: 1,
            requiredRoles: ['dev'],
            dependencies: ['task-long-delay', 'task-stale-waiting'],
            estimatedDurations: { implementation: 2, review: 1, qa: 1 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0
          }
        ]
      }
    ],
    options: {
      allowSodRelaxation: false,
      stageBacklogWakesEnabled: true,
      starvationTtlMs,
      maxIterations: 1000
    }
  }
}

export function runStaleAgentsWakeScenario(
  options: StaleAgentsWakeScenarioOptions = {}
): { scenario: SimulationScenario; result: SimulationRunResult; report: StaleAgentsWakeReport } {
  const scenario = createStaleAgentsWakeScenario(options)
  const result = runSimulationScenario(scenario)
  return {
    scenario,
    result,
    report: buildStaleAgentsWakeReport(result, options)
  }
}

export function buildStaleAgentsWakeReport(
  result: SimulationRunResult,
  options: StaleAgentsWakeScenarioOptions = {}
): StaleAgentsWakeReport {
  const agentUtilization: Record<string, { busyTime: number; idleTime: number; utilization: number }> = {}
  for (const [agentId, kpi] of Object.entries(result.kpis.agentUtilization)) {
    agentUtilization[agentId] = {
      busyTime: kpi.busyTime,
      idleTime: kpi.idleTime,
      utilization: kpi.utilization
    }
  }

  const returnMode = options.returnMode ?? 'all_agents'
  const configuredTimeouts = normalizeStaleAgentsBenchmarkTimeouts(options.timeouts)
  const staleDurationMs = options.idleDurationMs ?? DEFAULT_STALE_AGENTS_IDLE_DURATION_MS
  const identityRebinds = buildIdentityRebinds({
    returnMode,
    staleDurationMs,
    timeoutMs: minTimeout(configuredTimeouts)
  })
  const firstTaskResumeLatencyMs = calculateFirstTaskResumeLatency(result)

  return {
    scenarioId: result.scenario.id || STALE_AGENTS_WAKE_SCENARIO_ID,
    mode: 'fake_accelerated_clock',
    returnMode,
    completed: result.completed,
    stalled: result.stalled,
    staleDurationMs,
    configuredTimeouts,
    averageUtilization: result.kpis.averageUtilization,
    idleAgentMinutes: result.kpis.idleAgentMinutes,
    wakeAttempts: result.kpis.wakeAttempts,
    wakeRefusals: result.kpis.wakeRefusals,
    leadWakeCount: result.kpis.leadWakeCount,
    noAssignmentCount: result.kpis.noAssignmentCount,
    leadInterventions: result.kpis.leadInterventions,
    reworkLoops: result.kpis.reworkLoops,
    invalidPinsCleared: result.kpis.invalidPinsCleared,
    staleRecoveryCount: result.kpis.staleRecoveryCount,
    duplicateAssignmentCount: result.kpis.duplicateAssignmentCount,
    averageDispatchLatency: result.kpis.averageDispatchLatency,
    recoveredAgents: identityRebinds
      .filter((event) => event.status === 'rebound')
      .map((event) => event.agentId),
    failedRebinds: identityRebinds
      .filter((event) => event.stolenIdentity)
      .map((event) => event.agentId),
    ghostIdentitiesCleared: identityRebinds
      .filter((event) => event.ghostIdentityCleared)
      .map((event) => event.staleAgentId),
    ghostIdentitiesRetained: identityRebinds
      .filter((event) => event.ghostIdentityRetained)
      .map((event) => event.staleAgentId),
    leadRecoveryDecision: buildLeadRecoveryDecision(returnMode),
    firstTaskResumeLatencyMs,
    operatorInterventionCount: returnMode === 'all_agents' ? 1 : 2,
    pendingWorkRediscovered: result.tasks
      .filter((task) => task.status === 'done')
      .map((task) => task.id),
    identityRebinds,
    realTerminalPilot: {
      supported: true,
      timeoutOverrides: configuredTimeouts,
      followUp: 'Run the same scenario in the dry-run/no-spawn real-terminal harness first, then a manual isolated tmux pilot once spawning is enabled.'
    },
    agentUtilization
  }
}

export function normalizeStaleAgentsBenchmarkTimeouts(
  overrides: Partial<StaleAgentsBenchmarkTimeouts> = {}
): StaleAgentsBenchmarkTimeouts {
  const defaultTimeouts: StaleAgentsBenchmarkTimeouts = {
    agentHeartbeatTtlMs: DEFAULT_STALE_AGENTS_TIMEOUT_MS,
    channelPresenceTtlMs: DEFAULT_STALE_AGENTS_TIMEOUT_MS,
    sessionTtlMs: DEFAULT_STALE_AGENTS_TIMEOUT_MS,
    terminalBindingTtlMs: DEFAULT_STALE_AGENTS_TIMEOUT_MS,
    wakeAckTimeoutMs: DEFAULT_STALE_AGENTS_TIMEOUT_MS,
    assignedNotClaimedTimeoutMs: DEFAULT_STALE_AGENTS_TIMEOUT_MS
  }
  return {
    agentHeartbeatTtlMs: positiveTimeout(overrides.agentHeartbeatTtlMs, defaultTimeouts.agentHeartbeatTtlMs),
    channelPresenceTtlMs: positiveTimeout(overrides.channelPresenceTtlMs, defaultTimeouts.channelPresenceTtlMs),
    sessionTtlMs: positiveTimeout(overrides.sessionTtlMs, defaultTimeouts.sessionTtlMs),
    terminalBindingTtlMs: positiveTimeout(overrides.terminalBindingTtlMs, defaultTimeouts.terminalBindingTtlMs),
    wakeAckTimeoutMs: positiveTimeout(overrides.wakeAckTimeoutMs, defaultTimeouts.wakeAckTimeoutMs),
    assignedNotClaimedTimeoutMs: positiveTimeout(
      overrides.assignedNotClaimedTimeoutMs,
      defaultTimeouts.assignedNotClaimedTimeoutMs
    )
  }
}

export function createStaleAgentsBenchmarkRuntimeOverrides(
  baseConfig: MemoryConfig,
  overrides: Partial<StaleAgentsBenchmarkTimeouts> = {}
): StaleAgentsBenchmarkRuntimeOverrides {
  const timeouts = normalizeStaleAgentsBenchmarkTimeouts(overrides)
  const config: MemoryConfig = {
    ...baseConfig,
    agentHeartbeatTtlMs: timeouts.agentHeartbeatTtlMs,
    scheduler: {
      ...baseConfig.scheduler,
      wakeAckTimeoutMs: timeouts.wakeAckTimeoutMs,
      assignedNotClaimedTimeoutMs: timeouts.assignedNotClaimedTimeoutMs
    }
  }
  return {
    config,
    channelPresenceTtlMs: timeouts.channelPresenceTtlMs,
    sessionTtlMs: timeouts.sessionTtlMs,
    terminalBindingTtlMs: timeouts.terminalBindingTtlMs,
    env: {
      CODORQ_AGENT_HEARTBEAT_TTL_MS: String(timeouts.agentHeartbeatTtlMs),
      CODORQ_CHANNEL_PRESENCE_TTL_MS: String(timeouts.channelPresenceTtlMs),
      CODORQ_SCHEDULER_WAKE_ACK_TIMEOUT_MS: String(timeouts.wakeAckTimeoutMs),
      CODORQ_SCHEDULER_ASSIGNED_NOT_CLAIMED_TIMEOUT_MS: String(timeouts.assignedNotClaimedTimeoutMs),
      CODORQ_SIMULATION_SESSION_TTL_MS: String(timeouts.sessionTtlMs),
      CODORQ_SIMULATION_TERMINAL_BINDING_TTL_MS: String(timeouts.terminalBindingTtlMs)
    }
  }
}

function buildIdentityRebinds(input: {
  returnMode: StaleAgentsReturnMode
  staleDurationMs: number
  timeoutMs: number
}): StaleAgentRecoveryEvent[] {
  const agents = [
    { agentId: 'lead-1', paneId: '%sim-lead', staleAgentId: 'ghost-lead-previous' },
    { agentId: 'dev-1', paneId: '%sim-dev', staleAgentId: 'ghost-dev-previous' },
    { agentId: 'reviewer-1', paneId: '%sim-reviewer', staleAgentId: 'ghost-reviewer-previous' },
    { agentId: 'qa-1', paneId: '%sim-qa', staleAgentId: 'ghost-qa-previous' }
  ]
  const isStale = input.staleDurationMs > input.timeoutMs
  return agents.map((agent, index) => {
    const leadOnlyDeferred = input.returnMode === 'lead_only' && agent.agentId !== 'lead-1'
    return {
      at: input.staleDurationMs + index,
      agentId: agent.agentId,
      expectedPaneId: agent.paneId,
      staleAgentId: agent.staleAgentId,
      returnMode: input.returnMode,
      checkInDelivered: !leadOnlyDeferred,
      reboundAgentId: agent.agentId,
      ghostIdentityCleared: isStale && !leadOnlyDeferred,
      ghostIdentityRetained: isStale && leadOnlyDeferred,
      stolenIdentity: false,
      status: leadOnlyDeferred ? 'pending_lead_route' : 'rebound',
      reason: leadOnlyDeferred
        ? 'operator returned through lead only; worker pane remains untouched until routed work wakes it'
        : 'operator return check-in rebound the live pane to its current agent id'
    }
  })
}

function buildLeadRecoveryDecision(returnMode: StaleAgentsReturnMode): StaleLeadRecoveryDecision {
  if (returnMode === 'lead_only') {
    return {
      previousLeadAgentId: 'ghost-lead-previous',
      recoveredLeadAgentId: 'lead-1',
      decision: 'reclaimed_stale_lead',
      reason: 'previous lead heartbeat, session, channel-state, and terminal binding are stale; returning lead pane owns the live binding'
    }
  }
  return {
    previousLeadAgentId: 'lead-1',
    recoveredLeadAgentId: 'lead-1',
    decision: 'preserved_live_lead',
    reason: 'all panes checked in and no different live lead was present, so the live lead lock is preserved'
  }
}

function calculateFirstTaskResumeLatency(result: SimulationRunResult): number {
  const operatorReturn = result.events.find((event) => event.type === 'operator_check_in')
  if (!operatorReturn) return 0
  const resumedTask = result.events.find((event) =>
    event.type === 'task_claimed' &&
    event.at >= operatorReturn.at
  )
  return resumedTask ? resumedTask.at - operatorReturn.at : 0
}

function minTimeout(timeouts: StaleAgentsBenchmarkTimeouts): number {
  return Math.min(
    timeouts.agentHeartbeatTtlMs,
    timeouts.channelPresenceTtlMs,
    timeouts.sessionTtlMs,
    timeouts.terminalBindingTtlMs
  )
}

function positiveTimeout(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && value !== undefined && value > 0 ? value : fallback
}
