import { z } from 'zod'
import {
  AgentRoleSchema,
  agentSatisfiesRequiredRoles,
  roleSatisfies,
  type AgentRole
} from '../agents.js'
import { dispatch } from '../core/dispatcher/dispatch.js'
import type { DispatchAgentInput, DispatchTaskInput } from '../core/dispatcher/types.js'
import { getImpliedRoleForReadyStatus, type TaskStatus } from '../tasks/status.js'

/**
 * Deterministic fake-agent scheduler harness.
 *
 * This v0 runner deliberately stays in memory: fake agents, task stage changes,
 * wake attempts, and KPI aggregation all happen without creating live Codorq
 * agents/tasks. Later real-pane benchmark phases can reuse the same scenario
 * shape and KPI report while swapping the runner behind this boundary.
 */

const QueueStatusSchema = z.enum([
  'ready',
  'changes_required',
  'qa_failed',
  'ready_for_review',
  'ready_for_qa'
])

const ActiveStatusSchema = z.enum([
  'in_progress',
  'review_in_progress',
  'qa_in_progress'
])

const SimulationTaskStatusSchema = z.union([
  QueueStatusSchema,
  ActiveStatusSchema,
  z.literal('done'),
  z.literal('cancelled')
])

const DurationSchema = z.object({
  implementation: z.number().min(0),
  review: z.number().min(0).default(0),
  qa: z.number().min(0).default(0),
  rework: z.number().min(0).optional()
})

const FailureRatesSchema = z.object({
  implementation: z.number().min(0).max(1).default(0),
  review: z.number().min(0).max(1).default(0),
  qa: z.number().min(0).max(1).default(0)
}).default({})

export const SimulationAgentSchema = z.object({
  id: z.string().min(1),
  family: z.string().min(1).default('codex'),
  model: z.string().min(1).default('fake-agent'),
  roles: z.array(AgentRoleSchema).min(1),
  tier: z.number().int().min(1).max(5).default(3),
  maxParallel: z.number().int().min(1).default(1)
})

export const SimulationTaskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).optional(),
  status: SimulationTaskStatusSchema.default('ready'),
  priority: z.number().int().min(0).max(4).default(2),
  complexity: z.number().int().min(1).max(5).default(3),
  requiredRoles: z.array(AgentRoleSchema).min(1).default(['dev']),
  dependencies: z.array(z.string().min(1)).default([]),
  estimatedDurations: DurationSchema,
  failureRates: FailureRatesSchema,
  reworkLimit: z.number().int().min(0).default(3),
  assignedAgentId: z.string().min(1).optional()
})

export const SimulationSprintSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).optional(),
  tasks: z.array(SimulationTaskSchema).min(1)
})

export const SimulationScenarioSchema = z.object({
  id: z.string().min(1).optional(),
  seed: z.number().int().default(1),
  agents: z.array(SimulationAgentSchema).min(1),
  sprints: z.array(SimulationSprintSchema).min(1),
  options: z.object({
    allowSodRelaxation: z.boolean().default(false),
    stageBacklogWakesEnabled: z.boolean().default(true),
    starvationTtlMs: z.number().int().min(1).optional(),
    maxIterations: z.number().int().min(1).default(10000)
  }).default({})
})

export type SimulationAgent = z.infer<typeof SimulationAgentSchema>
export type SimulationTask = z.infer<typeof SimulationTaskSchema>
export type SimulationSprint = z.infer<typeof SimulationSprintSchema>
export type SimulationScenario = z.infer<typeof SimulationScenarioSchema>
export type SimulationTaskStatus = z.infer<typeof SimulationTaskStatusSchema>
export type SimulationQueueStatus = z.infer<typeof QueueStatusSchema>
export type SimulationActiveStatus = z.infer<typeof ActiveStatusSchema>

export type SimulationEventType =
  | 'wake_attempted'
  | 'wake_refused'
  | 'task_released'
  | 'task_claimed'
  | 'task_completed'
  | 'task_reworked'
  | 'task_done'
  | 'agent_idle'
  | 'dispatch_held'
  | 'invalid_pin_cleared'
  | 'operator_check_in'
  | 'simulation_stalled'

export interface SimulationEvent {
  at: number
  type: SimulationEventType
  taskId?: string
  sprintId?: string
  agentId?: string
  fromStatus?: SimulationTaskStatus
  toStatus?: SimulationTaskStatus
  reason?: string
  duration?: number
}

export interface SimulationQueueWaitSummary {
  count: number
  total: number
  average: number
  max: number
}

export interface SimulationAgentKpi {
  busyTime: number
  idleTime: number
  utilization: number
  completedStages: number
}

export interface SimulationKpis {
  makespan: number
  totalSimulatedTime: number
  tasksCompleted: number
  averageUtilization: number
  idleAgentMinutes: number
  stalledStageCount: number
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
  averageDispatchLatency: number
  queueWaitByStatus: Record<string, SimulationQueueWaitSummary>
  agentUtilization: Record<string, SimulationAgentKpi>
}

export interface SimulationTaskResult {
  id: string
  title: string
  sprintId: string
  status: SimulationTaskStatus
  completedAt?: number
  reworkCount: number
  implementerAgentId?: string
  reviewerAgentId?: string
  qaAgentId?: string
}

export interface SimulationRunResult {
  scenario: SimulationScenario
  completed: boolean
  stalled: boolean
  events: SimulationEvent[]
  tasks: SimulationTaskResult[]
  kpis: SimulationKpis
}

interface SimulationTaskState {
  spec: SimulationTask
  sprintId: string
  status: SimulationTaskStatus
  released: boolean
  assignedAgentId?: string
  activeAgentId?: string
  startedAt?: number
  finishAt?: number
  enteredQueueAt?: number
  originalEnteredQueueAt?: number
  completedAt?: number
  reworkCount: number
  implementerAgentId?: string
  reviewerAgentId?: string
  qaAgentId?: string
  hadStarvationEscalation?: boolean
  history: Array<{
    at: number
    from: SimulationTaskStatus
    to: SimulationTaskStatus
    actorAgentId?: string
    actorFamily?: string
  }>
}

interface AgentRuntime {
  spec: SimulationAgent
  busyTime: number
  completedStages: number
}

interface QueueWaitAccumulator {
  count: number
  total: number
  max: number
}

interface MutableKpis {
  wakeAttempts: number
  wakeRefusals: number
  leadInterventions: number
  leadActionReasons: Record<string, number>
  sodFallbacks: number
  wrongRoleAssignments: number
  noAssignmentCount: number
  invalidPinsCleared: number
  reworkLoops: number
  staleRecoveryCount: number
  duplicateAssignmentCount: number
  dispatchLatencySum: number
  dispatchLatencyCount: number
  queueWaitByStatus: Record<string, QueueWaitAccumulator>
}

export function parseSimulationScenario(input: unknown): SimulationScenario {
  return SimulationScenarioSchema.parse(input)
}

export function runSimulationScenario(input: unknown): SimulationRunResult {
  const scenario = parseSimulationScenario(input)
  const events: SimulationEvent[] = []
  const rng = createSeededRandom(scenario.seed)
  const agents = new Map<string, AgentRuntime>()
  for (const agent of scenario.agents) {
    agents.set(agent.id, { spec: agent, busyTime: 0, completedStages: 0 })
  }

  const tasks = new Map<string, SimulationTaskState>()
  const dependents = new Map<string, number>()
  for (const sprint of scenario.sprints) {
    for (const task of sprint.tasks) {
      const released = task.dependencies.length === 0 && isQueueStatus(task.status)
      const state: SimulationTaskState = {
        spec: task,
        sprintId: sprint.id,
        status: task.status,
        released: task.status === 'done' || task.status === 'cancelled' ? true : released,
        assignedAgentId: task.assignedAgentId,
        enteredQueueAt: released ? 0 : undefined,
        originalEnteredQueueAt: released ? 0 : undefined,
        reworkCount: 0,
        history: []
      }
      if (tasks.has(task.id)) {
        throw new Error(`Duplicate simulation task id: ${task.id}`)
      }
      tasks.set(task.id, state)
      for (const dependencyId of task.dependencies) {
        dependents.set(dependencyId, (dependents.get(dependencyId) || 0) + 1)
      }
    }
  }

  const mutableKpis: MutableKpis = {
    wakeAttempts: 0,
    wakeRefusals: 0,
    leadInterventions: 0,
    leadActionReasons: {},
    sodFallbacks: 0,
    wrongRoleAssignments: 0,
    noAssignmentCount: 0,
    invalidPinsCleared: 0,
    reworkLoops: 0,
    staleRecoveryCount: 0,
    duplicateAssignmentCount: 0,
    dispatchLatencySum: 0,
    dispatchLatencyCount: 0,
    queueWaitByStatus: {}
  }

  let now = 0
  let stalled = false
  let iterations = 0
  const maxIterations = scenario.options.maxIterations

  releaseDependencyReadyTasks(tasks, events, now)

  while (!allTerminal(tasks) && iterations < maxIterations) {
    iterations += 1
    completeDueWork({
      now,
      tasks,
      agents,
      events,
      rng,
      kpis: mutableKpis
    })
    releaseDependencyReadyTasks(tasks, events, now)

    let claimed = false
    do {
      claimed = dispatchReadyWork({
        now,
        scenario,
        tasks,
        dependents,
        agents,
        events,
        kpis: mutableKpis
      })
    } while (claimed)

    if (allTerminal(tasks)) break

    const nextFinishAt = nextFinishTime(tasks)
    if (nextFinishAt === undefined) {
      stalled = true
      events.push({ at: now, type: 'simulation_stalled', reason: 'No runnable tasks and no active work.' })
      break
    }
    recordIdleInterval(now, nextFinishAt, agents, tasks, events)
    now = nextFinishAt
  }

  if (iterations >= maxIterations && !allTerminal(tasks)) {
    stalled = true
    events.push({ at: now, type: 'simulation_stalled', reason: `Exceeded maxIterations ${maxIterations}.` })
  }

  const totalSimulatedTime = now
  const kpis = finalizeKpis(mutableKpis, agents, tasks, totalSimulatedTime)
  return {
    scenario,
    completed: !stalled && allTerminal(tasks),
    stalled,
    events,
    tasks: Array.from(tasks.values()).map((task) => ({
      id: task.spec.id,
      title: task.spec.title || task.spec.id,
      sprintId: task.sprintId,
      status: task.status,
      completedAt: task.completedAt,
      reworkCount: task.reworkCount,
      implementerAgentId: task.implementerAgentId,
      reviewerAgentId: task.reviewerAgentId,
      qaAgentId: task.qaAgentId
    })),
    kpis
  }
}

function dispatchReadyWork(input: {
  now: number
  scenario: SimulationScenario
  tasks: Map<string, SimulationTaskState>
  dependents: Map<string, number>
  agents: Map<string, AgentRuntime>
  events: SimulationEvent[]
  kpis: MutableKpis
}): boolean {
  const dispatchTasks = Array.from(input.tasks.values())
    .filter((task) =>
      task.released &&
      isQueueStatus(task.status) &&
      (input.scenario.options.stageBacklogWakesEnabled || !isStageBacklogStatus(task.status))
    )
    .map((task) => toDispatchTask(task, input.dependents, input.now))

  if (dispatchTasks.length === 0) return false

  const dispatchAgents = Array.from(input.agents.values())
    .map((agent) => toDispatchAgent(agent, input.tasks))

  const result = dispatch({
    tasks: dispatchTasks,
    agents: dispatchAgents,
    clock: new Date(input.now)
  }, {
    allowSodRelaxation: input.scenario.options.allowSodRelaxation,
    starvationTtlMs: input.scenario.options.starvationTtlMs
  })

  input.kpis.wakeAttempts += result.selections.length + result.holds.length
  input.kpis.wakeRefusals += result.holds.length
  input.kpis.noAssignmentCount += result.holds.length
  const escalatedHolds = result.holds.filter((hold) => hold.decision.outcome === 'escalated')
  input.kpis.leadInterventions += escalatedHolds.length
  for (const hold of escalatedHolds) {
    input.kpis.leadActionReasons[hold.reasonCode] = (input.kpis.leadActionReasons[hold.reasonCode] || 0) + 1
  }

  let pinsCleared = 0
  for (const taskId of result.invalidPinsToClear) {
    const task = input.tasks.get(taskId)
    if (!task?.assignedAgentId) continue
    const previousAgentId = task.assignedAgentId
    task.assignedAgentId = undefined
    input.kpis.invalidPinsCleared += 1
    pinsCleared += 1
    input.events.push({
      at: input.now,
      type: 'invalid_pin_cleared',
      taskId,
      sprintId: task.sprintId,
      agentId: previousAgentId,
      fromStatus: task.status,
      toStatus: task.status,
      reason: 'dispatcher invalidPinsToClear'
    })
  }

  for (const hold of result.holds) {
    const task = input.tasks.get(hold.taskId)
    if (task && hold.decision.outcome === 'escalated') {
      task.enteredQueueAt = input.now
      task.hadStarvationEscalation = true
      input.events.push({
        at: input.now,
        type: 'operator_check_in',
        taskId: hold.taskId,
        sprintId: task.sprintId,
        reason: 'operator c command wakes lead/agent after starvation'
      })
    }
    input.events.push({
      at: input.now,
      type: 'wake_attempted',
      taskId: hold.taskId,
      sprintId: task?.sprintId,
      fromStatus: task?.status,
      reason: hold.reasonCode
    })
    input.events.push({
      at: input.now,
      type: 'wake_refused',
      taskId: hold.taskId,
      sprintId: task?.sprintId,
      fromStatus: task?.status,
      reason: hold.reasonCode
    })
    input.events.push({
      at: input.now,
      type: 'dispatch_held',
      taskId: hold.taskId,
      sprintId: task?.sprintId,
      fromStatus: task?.status,
      reason: hold.reasonCode
    })
  }

  for (const selection of result.selections) {
    const task = input.tasks.get(selection.taskId)
    const agent = input.agents.get(selection.agentId)
    if (!task || !agent || !isQueueStatus(task.status)) continue
    input.events.push({
      at: input.now,
      type: 'wake_attempted',
      taskId: selection.taskId,
      sprintId: task.sprintId,
      agentId: selection.agentId,
      fromStatus: task.status,
      reason: selection.decision.reasonCode
    })
    claimTask(input.now, task, agent, input.events, input.kpis)
  }

  return result.selections.length > 0 || pinsCleared > 0
}

function claimTask(
  now: number,
  task: SimulationTaskState,
  agent: AgentRuntime,
  events: SimulationEvent[],
  kpis: MutableKpis
): void {
  if (!isQueueStatus(task.status)) return
  const fromStatus: SimulationQueueStatus = task.status
  if (!agentCoversQueueStatus(agent.spec, task)) {
    kpis.wrongRoleAssignments += 1
  }
  if (violatesIdealSod(fromStatus, task, agent.spec.id)) {
    kpis.sodFallbacks += 1
  }

  if (task.assignedAgentId && task.assignedAgentId !== agent.spec.id) {
    kpis.duplicateAssignmentCount += 1
  }

  if (task.hadStarvationEscalation) {
    kpis.staleRecoveryCount += 1
    task.hadStarvationEscalation = false
  }

  const latency = now - (task.originalEnteredQueueAt ?? task.enteredQueueAt ?? now)
  kpis.dispatchLatencySum += latency
  kpis.dispatchLatencyCount += 1

  recordQueueWait(kpis, fromStatus, latency)
  const toStatus = activeStatusForQueueStatus(fromStatus)
  const duration = durationForQueueStatus(fromStatus, task.spec)
  task.status = toStatus
  task.activeAgentId = agent.spec.id
  task.assignedAgentId = agent.spec.id
  task.startedAt = now
  task.finishAt = now + duration
  task.history.push({ at: now, from: fromStatus, to: toStatus, actorAgentId: agent.spec.id, actorFamily: agent.spec.family })
  events.push({
    at: now,
    type: 'task_claimed',
    taskId: task.spec.id,
    sprintId: task.sprintId,
    agentId: agent.spec.id,
    fromStatus,
    toStatus
  })
}

function completeDueWork(input: {
  now: number
  tasks: Map<string, SimulationTaskState>
  agents: Map<string, AgentRuntime>
  events: SimulationEvent[]
  rng: () => number
  kpis: MutableKpis
}): void {
  const dueTasks = Array.from(input.tasks.values())
    .filter((task) => isActiveStatus(task.status) && task.finishAt !== undefined && task.finishAt <= input.now)
    .sort((left, right) => left.spec.id.localeCompare(right.spec.id))

  for (const task of dueTasks) {
    const agentId = task.activeAgentId
    const agent = agentId ? input.agents.get(agentId) : undefined
    if (agent && task.startedAt !== undefined) {
      agent.busyTime += Math.max(0, input.now - task.startedAt)
      agent.completedStages += 1
    }

    const fromStatus = task.status
    const nextStatus = nextQueueStatusAfterCompletion(task, input.rng, input.kpis)
    const isDone = nextStatus === 'done'
    task.status = nextStatus
    task.activeAgentId = undefined
    task.assignedAgentId = undefined
    task.startedAt = undefined
    task.finishAt = undefined
    const isQueue = isQueueStatus(nextStatus)
    task.enteredQueueAt = isQueue ? input.now : undefined
    task.originalEnteredQueueAt = isQueue ? input.now : undefined
    if (fromStatus === 'in_progress' && agentId) task.implementerAgentId = agentId
    if (fromStatus === 'review_in_progress' && agentId) task.reviewerAgentId = agentId
    if (fromStatus === 'qa_in_progress' && agentId) task.qaAgentId = agentId
    if (isDone) task.completedAt = input.now

    task.history.push({
      at: input.now,
      from: fromStatus,
      to: nextStatus,
      actorAgentId: agentId,
      actorFamily: agent?.spec.family
    })
    input.events.push({
      at: input.now,
      type: isDone ? 'task_done' : nextStatus === 'changes_required' || nextStatus === 'qa_failed' ? 'task_reworked' : 'task_completed',
      taskId: task.spec.id,
      sprintId: task.sprintId,
      agentId,
      fromStatus,
      toStatus: nextStatus
    })
  }
}

function nextQueueStatusAfterCompletion(
  task: SimulationTaskState,
  rng: () => number,
  kpis: MutableKpis
): SimulationQueueStatus | 'done' {
  if (task.status === 'in_progress') {
    if (shouldRework(task, 'implementation', rng)) {
      kpis.reworkLoops += 1
      return 'changes_required'
    }
    return 'ready_for_review'
  }
  if (task.status === 'review_in_progress') {
    if (shouldRework(task, 'review', rng)) {
      kpis.reworkLoops += 1
      return 'changes_required'
    }
    return 'ready_for_qa'
  }
  if (task.status === 'qa_in_progress') {
    if (shouldRework(task, 'qa', rng)) {
      kpis.reworkLoops += 1
      return 'qa_failed'
    }
    return 'done'
  }
  return 'done'
}

function shouldRework(
  task: SimulationTaskState,
  stage: keyof SimulationTask['failureRates'],
  rng: () => number
): boolean {
  if (task.reworkCount >= task.spec.reworkLimit) return false
  const rate = task.spec.failureRates[stage] || 0
  if (rate <= 0) return false
  if (rng() >= rate) return false
  task.reworkCount += 1
  return true
}

function releaseDependencyReadyTasks(
  tasks: Map<string, SimulationTaskState>,
  events: SimulationEvent[],
  now: number
): void {
  for (const task of Array.from(tasks.values()).sort((left, right) => left.spec.id.localeCompare(right.spec.id))) {
    if (task.released || !isQueueStatus(task.status)) continue
    const dependenciesDone = task.spec.dependencies.every((dependencyId) => tasks.get(dependencyId)?.status === 'done')
    if (!dependenciesDone) continue
    task.released = true
    task.enteredQueueAt = now
    task.originalEnteredQueueAt = now
    events.push({
      at: now,
      type: 'task_released',
      taskId: task.spec.id,
      sprintId: task.sprintId,
      toStatus: task.status
    })
  }
}

function toDispatchTask(
  task: SimulationTaskState,
  dependents: Map<string, number>,
  now: number
): DispatchTaskInput {
  const requiredRoles = requiredRolesForQueueStatus(task.status as SimulationQueueStatus, task.spec.requiredRoles)
  return {
    id: task.spec.id,
    title: task.spec.title || task.spec.id,
    status: task.status,
    priority: task.spec.priority,
    complexity: task.spec.complexity,
    updatedAt: new Date(task.enteredQueueAt ?? now).toISOString(),
    requiredRoles,
    assignedAgentId: task.assignedAgentId,
    criticalPath: (dependents.get(task.spec.id) || 0) > 0,
    dependentCount: dependents.get(task.spec.id) || 0,
    executionReady: true,
    metadata: {
      lastImplementerAgentId: task.implementerAgentId,
      lastReviewerAgentId: task.reviewerAgentId,
      routing: {
        implementationRequiredRoles: task.spec.requiredRoles,
        lastImplementerAgentId: task.implementerAgentId,
        lastReviewerAgentId: task.reviewerAgentId
      },
      execution: {
        history: task.history
      }
    }
  } as DispatchTaskInput
}

function toDispatchAgent(agent: AgentRuntime, tasks: Map<string, SimulationTaskState>): DispatchAgentInput {
  const inProgressCount = Array.from(tasks.values())
    .filter((task) => task.activeAgentId === agent.spec.id)
    .length
  return {
    id: agent.spec.id,
    family: agent.spec.family,
    model: agent.spec.model,
    roles: agent.spec.roles,
    tier: agent.spec.tier,
    isLive: true,
    status: 'active',
    isIdle: inProgressCount === 0,
    inProgressCount,
    maxParallel: agent.spec.maxParallel
  }
}

function activeStatusForQueueStatus(status: SimulationQueueStatus): SimulationActiveStatus {
  if (status === 'ready_for_review') return 'review_in_progress'
  if (status === 'ready_for_qa') return 'qa_in_progress'
  return 'in_progress'
}

function durationForQueueStatus(status: SimulationQueueStatus, task: SimulationTask): number {
  if (status === 'ready_for_review') return task.estimatedDurations.review
  if (status === 'ready_for_qa') return task.estimatedDurations.qa
  if (status === 'changes_required' || status === 'qa_failed') {
    return task.estimatedDurations.rework ?? task.estimatedDurations.implementation
  }
  return task.estimatedDurations.implementation
}

function requiredRolesForQueueStatus(
  status: SimulationQueueStatus,
  implementationRoles: AgentRole[]
): AgentRole[] {
  if (status === 'ready_for_review') return ['reviewer']
  if (status === 'ready_for_qa') return ['qa']
  return implementationRoles.length > 0 ? implementationRoles : ['dev']
}

function agentCoversQueueStatus(agent: SimulationAgent, task: SimulationTaskState): boolean {
  const impliedRole = getImpliedRoleForReadyStatus(task.status as TaskStatus)
  if (impliedRole) return roleSatisfies(impliedRole, agent.roles)
  return agentSatisfiesRequiredRoles(agent.roles, task.spec.requiredRoles)
}

function violatesIdealSod(status: SimulationQueueStatus, task: SimulationTaskState, agentId: string): boolean {
  if (status === 'ready_for_review') return task.implementerAgentId === agentId
  if (status === 'ready_for_qa') return task.implementerAgentId === agentId || task.reviewerAgentId === agentId
  return false
}

function recordQueueWait(
  kpis: MutableKpis,
  status: SimulationQueueStatus,
  duration: number
): void {
  const existing = kpis.queueWaitByStatus[status] || { count: 0, total: 0, max: 0 }
  existing.count += 1
  existing.total += duration
  existing.max = Math.max(existing.max, duration)
  kpis.queueWaitByStatus[status] = existing
}

function recordIdleInterval(
  now: number,
  nextFinishAt: number,
  agents: Map<string, AgentRuntime>,
  tasks: Map<string, SimulationTaskState>,
  events: SimulationEvent[]
): void {
  const duration = nextFinishAt - now
  if (duration <= 0) return

  const activeCounts = new Map<string, number>()
  for (const task of tasks.values()) {
    if (!task.activeAgentId) continue
    activeCounts.set(task.activeAgentId, (activeCounts.get(task.activeAgentId) || 0) + 1)
  }

  for (const [agentId] of agents) {
    if ((activeCounts.get(agentId) || 0) > 0) continue
    events.push({
      at: now,
      type: 'agent_idle',
      agentId,
      reason: 'no_active_work',
      duration
    })
  }
}

function finalizeKpis(
  mutable: MutableKpis,
  agents: Map<string, AgentRuntime>,
  tasks: Map<string, SimulationTaskState>,
  totalSimulatedTime: number
): SimulationKpis {
  const queueWaitByStatus: Record<string, SimulationQueueWaitSummary> = {}
  for (const [status, row] of Object.entries(mutable.queueWaitByStatus)) {
    queueWaitByStatus[status] = {
      count: row.count,
      total: row.total,
      average: row.count > 0 ? row.total / row.count : 0,
      max: row.max
    }
  }

  const agentUtilization: Record<string, SimulationAgentKpi> = {}
  for (const [agentId, agent] of agents) {
    const busyTime = agent.busyTime
    const idleTime = Math.max(0, totalSimulatedTime - busyTime)
    agentUtilization[agentId] = {
      busyTime,
      idleTime,
      utilization: totalSimulatedTime > 0 ? busyTime / totalSimulatedTime : 0,
      completedStages: agent.completedStages
    }
  }
  const utilizationValues = Object.values(agentUtilization).map((kpi) => kpi.utilization)
  const averageUtilization = utilizationValues.length > 0
    ? utilizationValues.reduce((total, value) => total + value, 0) / utilizationValues.length
    : 0
  const idleAgentMinutes = Object.values(agentUtilization)
    .reduce((total, kpi) => total + kpi.idleTime, 0)
  const stalledStageCount = Array.from(tasks.values()).filter((task) =>
    task.status === 'ready_for_review' ||
    task.status === 'ready_for_qa' ||
    task.status === 'changes_required' ||
    task.status === 'qa_failed'
  ).length

  const averageDispatchLatency = mutable.dispatchLatencyCount > 0
    ? mutable.dispatchLatencySum / mutable.dispatchLatencyCount
    : 0

  return {
    makespan: totalSimulatedTime,
    totalSimulatedTime,
    tasksCompleted: Array.from(tasks.values()).filter((task) => task.status === 'done').length,
    averageUtilization,
    idleAgentMinutes,
    stalledStageCount,
    wakeAttempts: mutable.wakeAttempts,
    wakeRefusals: mutable.wakeRefusals,
    wakeSkips: mutable.wakeRefusals,
    leadWakeCount: mutable.leadInterventions,
    leadInterventions: mutable.leadInterventions,
    leadActionReasons: mutable.leadActionReasons,
    sodFallbacks: mutable.sodFallbacks,
    wrongRoleAssignments: mutable.wrongRoleAssignments,
    noAssignmentCount: mutable.noAssignmentCount,
    invalidPinsCleared: mutable.invalidPinsCleared,
    reworkLoops: mutable.reworkLoops,
    staleRecoveryCount: mutable.staleRecoveryCount,
    duplicateAssignmentCount: mutable.duplicateAssignmentCount,
    averageDispatchLatency,
    queueWaitByStatus,
    agentUtilization
  }
}

function nextFinishTime(tasks: Map<string, SimulationTaskState>): number | undefined {
  const finishTimes = Array.from(tasks.values())
    .map((task) => task.finishAt)
    .filter((value): value is number => value !== undefined)
  if (finishTimes.length === 0) return undefined
  return Math.min(...finishTimes)
}

function allTerminal(tasks: Map<string, SimulationTaskState>): boolean {
  return Array.from(tasks.values()).every((task) => task.status === 'done' || task.status === 'cancelled')
}

function isQueueStatus(status: SimulationTaskStatus): status is SimulationQueueStatus {
  return status === 'ready' ||
    status === 'changes_required' ||
    status === 'qa_failed' ||
    status === 'ready_for_review' ||
    status === 'ready_for_qa'
}

function isActiveStatus(status: SimulationTaskStatus): status is SimulationActiveStatus {
  return status === 'in_progress' || status === 'review_in_progress' || status === 'qa_in_progress'
}

function isStageBacklogStatus(status: SimulationTaskStatus): boolean {
  return status === 'ready_for_review' || status === 'ready_for_qa'
}

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0
  if (state === 0) state = 0x9e3779b9
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}
