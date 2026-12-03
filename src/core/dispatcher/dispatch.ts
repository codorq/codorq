import { sodExceptionFor, readSodException } from '../sod-exception.js'
import { AgentRole, agentSatisfiesRequiredRoles, roleSatisfies } from '../../agents.js'
import { evaluateCapabilityFloor } from '../capability-router.js'
import { TaskStatus, getImpliedRoleForReadyStatus } from '../../tasks/status.js'
import {
  DispatchInputs,
  DispatchSelection,
  DispatchHold,
  DispatchTaskInput,
  DispatchAgentInput,
  ScoredPair,
  DispatchDecision,
  ReasonCode
} from './types.js'
import { scoreTaskAgentPair } from './scoring.js'
import { applyFence } from './fence.js'
import {
  filterPairsBySpecialisationDominance, selectAssignments } from './select.js'
import { allowsSodRelaxation, readReviewStageSodAgentIds, readSourceSodActors, violatesStageSeparationOfDuties } from '../task-stage-routing.js'
import { readSodSourceFallbackSelection, sodSourceFallbackSelectionFor } from '../sod-source-fallback.js'
import { evaluateReleaseDispatchPolicy } from '../releases.js'

export interface DispatchResult {
  selections: DispatchSelection[]
  holds: DispatchHold[]
  invalidPinsToClear: string[] // Task IDs with stage-invalid direct pins
}

// -----------------------------------------------------------------------------
// G7: Separation of Duties (SoD) Provenance Helpers
// -----------------------------------------------------------------------------

export function resolveImplementerFamily(task: DispatchTaskInput, history: any[]): string | undefined {
  const metadata = (task as any).metadata || {}
  const routing = metadata.routing && typeof metadata.routing === 'object' ? metadata.routing : {}
  if (typeof routing.implementerFamily === 'string' && routing.implementerFamily.trim()) {
    return routing.implementerFamily
  }
  if (typeof metadata.implementerFamily === 'string' && metadata.implementerFamily.trim()) {
    return metadata.implementerFamily
  }
  if (Array.isArray(history)) {
    // Scan backwards for most recent implementation completion transition (e.g. to ready_for_review)
    for (let i = history.length - 1; i >= 0; i--) {
      const entry = history[i]
      if (entry.to === 'ready_for_review' && entry.actorFamily) {
        return entry.actorFamily
      }
    }
    // Backup implementation transition (e.g. to review_in_progress or any dev stage)
    for (let i = history.length - 1; i >= 0; i--) {
      const entry = history[i]
      if (entry.from === 'in_progress' && entry.actorFamily) {
        return entry.actorFamily
      }
    }
  }
  return task.ownerAgent
}

function readTaskMetadata(task: DispatchTaskInput): Record<string, any> {
  const metadata = (task as any).metadata
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}
}

function readTaskRouting(metadata: Record<string, any>): Record<string, any> {
  const routing = metadata.routing
  return routing && typeof routing === 'object' && !Array.isArray(routing) ? routing : {}
}

function readString(input: unknown): string | undefined {
  return typeof input === 'string' && input.trim() ? input : undefined
}

function addHistoryActorId(out: Set<string>, history: any[], predicate: (entry: any) => boolean): void {
  if (!Array.isArray(history)) return
  for (const entry of history) {
    if (!predicate(entry)) continue
    const actorAgentId = readString(entry.actorAgentId)
    if (actorAgentId) out.add(actorAgentId)
  }
}

function latestHistoryActorId(history: any[], predicate: (entry: any) => boolean): string | undefined {
  if (!Array.isArray(history)) return undefined
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i]
    if (!predicate(entry)) continue
    const actorAgentId = readString(entry.actorAgentId)
    if (actorAgentId) return actorAgentId
  }
  return undefined
}

function resolveImplementerAgentIds(task: DispatchTaskInput, history: any[]): Set<string> {
  const metadata = readTaskMetadata(task)
  const routing = readTaskRouting(metadata)
  const out = new Set<string>()
  for (const value of [
    metadata.lastImplementerAgentId,
    metadata.implementerAgentId,
    metadata.implementationAssignedAgentId,
    routing.lastImplementerAgentId,
    routing.implementerAgentId,
    routing.implementationAssignedAgentId
  ]) {
    const id = readString(value)
    if (id) out.add(id)
  }
  const latestReadyForReview = latestHistoryActorId(history, (entry) => entry.to === 'ready_for_review')
  if (latestReadyForReview) out.add(latestReadyForReview)
  const latestImplementation = latestHistoryActorId(history, (entry) => entry.from === 'in_progress')
  if (latestImplementation) out.add(latestImplementation)
  return out
}

function resolveReviewerAgentIds(task: DispatchTaskInput, history: any[]): Set<string> {
  const metadata = readTaskMetadata(task)
  const routing = readTaskRouting(metadata)
  const out = new Set<string>()
  for (const value of [
    metadata.lastReviewerAgentId,
    metadata.reviewerAgentId,
    metadata.reviewAssignedAgentId,
    routing.lastReviewerAgentId,
    routing.reviewerAgentId,
    routing.reviewAssignedAgentId
  ]) {
    const id = readString(value)
    if (id) out.add(id)
  }
  const latestReadyForQa = latestHistoryActorId(history, (entry) => entry.to === 'ready_for_qa')
  if (latestReadyForQa) out.add(latestReadyForQa)
  return out
}

function resolvePriorQaAgentIds(task: DispatchTaskInput, history: any[]): Set<string> {
  const metadata = readTaskMetadata(task)
  const routing = readTaskRouting(metadata)
  const out = new Set<string>()
  for (const value of [
    metadata.lastQaAgentId,
    metadata.qaAgentId,
    metadata.qaAssignedAgentId,
    routing.lastQaAgentId,
    routing.qaAgentId,
    routing.qaAssignedAgentId
  ]) {
    const id = readString(value)
    if (id) out.add(id)
  }
  addHistoryActorId(out, history, (entry) => entry.to === 'qa_failed' || entry.to === 'done')
  return out
}

/**
 * Agent ids that must not receive a stage assignment for `targetStatus`, derived
 * from task metadata alone when no history is available. This is the agent-id
 * half of `satisfiesSeparationOfDuties`, exposed for callers that assign outside
 * dispatch (assignment recovery) and therefore must apply the same exclusions.
 */
export function collectStageSodExcludedAgentIds(
  metadata: Record<string, unknown> | undefined,
  targetStatus: string,
  history: any[] = []
): Set<string> {
  const excluded = new Set<string>()
  if (!metadata || allowsSodRelaxation(metadata)) return excluded
  const task = { metadata } as unknown as DispatchTaskInput
  const sourceActors = readSourceSodActors(metadata)
  // A lead-authorized fallback selection frees its agent from the source-provenance exclusion only;
  // anything the current task's own history excludes is added below and still applies.
  const selectedId = readSodSourceFallbackSelection(metadata)?.selectedAgentId
  const fallbackSelectedId = selectedId && sodSourceFallbackSelectionFor(metadata, targetStatus, selectedId) ? selectedId : undefined
  const addSourceActors = (): void => {
    for (const id of [...sourceActors.implementers, ...sourceActors.reviewers]) {
      if (id !== fallbackSelectedId) excluded.add(id)
    }
  }

  if (targetStatus === 'ready_for_review' || targetStatus === 'review_in_progress') {
    addSourceActors()
    for (const id of resolveImplementerAgentIds(task, history)) excluded.add(id)
    addHistoryActorId(excluded, history, (entry) => entry.to === 'changes_required' || entry.to === 'ready_for_qa')
    const { qaAgentId, failedReviewerAgentId } = readReviewStageSodAgentIds(metadata)
    if (qaAgentId) excluded.add(qaAgentId)
    if (failedReviewerAgentId) excluded.add(failedReviewerAgentId)
    const exception = readSodException(metadata)
    if (exception && sodExceptionFor(metadata, targetStatus, exception.agentId)) excluded.delete(exception.agentId)
    return excluded
  }

  if (targetStatus === 'ready_for_qa' || targetStatus === 'qa_in_progress') {
    addSourceActors()
    for (const id of resolveImplementerAgentIds(task, history)) excluded.add(id)
    for (const id of resolveReviewerAgentIds(task, history)) excluded.add(id)
    for (const id of resolvePriorQaAgentIds(task, history)) excluded.add(id)
  }

  const exception = readSodException(metadata)
  if (exception && sodExceptionFor(metadata, targetStatus, exception.agentId)) excluded.delete(exception.agentId)
  return excluded
}

export function satisfiesSeparationOfDuties(
  task: DispatchTaskInput,
  agentFamily: string,
  targetStatus: string,
  history: any[],
  allowSodRelaxation = false,
  agentId?: string
): boolean {
  if (allowSodRelaxation || sodExceptionFor(readTaskMetadata(task), targetStatus, agentId)) return true

  const sourceActors = readSourceSodActors(readTaskMetadata(task))
  if (
    agentId &&
    (targetStatus === 'ready_for_review' || targetStatus === 'review_in_progress' ||
      targetStatus === 'ready_for_qa' || targetStatus === 'qa_in_progress') &&
    (sourceActors.implementers.includes(agentId) || sourceActors.reviewers.includes(agentId)) &&
    !sodSourceFallbackSelectionFor(readTaskMetadata(task), targetStatus, agentId)
  ) return false

  // If task status implies review
  if (targetStatus === 'ready_for_review' || targetStatus === 'review_in_progress') {
    // Same rule the claim gate enforces, so dispatch never picks an agent task_update would refuse.
    if (agentId && violatesStageSeparationOfDuties(readTaskMetadata(task), targetStatus, agentId)) return false
    const implementerAgentIds = resolveImplementerAgentIds(task, history)
    if (agentId && implementerAgentIds.size > 0) {
      if (implementerAgentIds.has(agentId)) return false
    } else {
      const implementer = resolveImplementerFamily(task, history)
      if (implementer === agentFamily) return false
    }

    // Scan history for prior reviewer families to block self-re-review
    if (Array.isArray(history)) {
      const priorReviewerAgentIds = new Set<string>()
      for (const entry of history) {
        if ((entry.to === 'changes_required' || entry.to === 'ready_for_qa') && entry.actorFamily) {
          const actorAgentId = readString(entry.actorAgentId)
          if (actorAgentId) priorReviewerAgentIds.add(actorAgentId)
        }
      }
      if (agentId && priorReviewerAgentIds.size > 0) {
        if (priorReviewerAgentIds.has(agentId)) return false
      } else {
        for (const entry of history) {
          if ((entry.to === 'changes_required' || entry.to === 'ready_for_qa') && entry.actorFamily) {
            if (entry.actorFamily === agentFamily) return false
          }
        }
      }
    }
  }

  // If task status implies QA
  if (targetStatus === 'ready_for_qa' || targetStatus === 'qa_in_progress') {
    const implementerAgentIds = resolveImplementerAgentIds(task, history)
    if (agentId && implementerAgentIds.size > 0) {
      if (implementerAgentIds.has(agentId)) return false
    } else {
      const implementer = resolveImplementerFamily(task, history)
      if (implementer === agentFamily) return false
    }

    const reviewerAgentIds = resolveReviewerAgentIds(task, history)
    if (agentId && reviewerAgentIds.size > 0) {
      if (reviewerAgentIds.has(agentId)) return false
    } else {
      const metadata = readTaskMetadata(task)
      const routing = readTaskRouting(metadata)
      const reviewerFamily = typeof routing.reviewerFamily === 'string' && routing.reviewerFamily.trim()
        ? routing.reviewerFamily
        : (typeof metadata.reviewerFamily === 'string' && metadata.reviewerFamily.trim() ? metadata.reviewerFamily : undefined)
      if (reviewerFamily === agentFamily) return false
    }

    if (Array.isArray(history)) {
      // Block the reviewer family who approved the task to ready_for_qa
      if (!(agentId && reviewerAgentIds.size > 0)) {
        for (let i = history.length - 1; i >= 0; i--) {
          const entry = history[i]
          if (entry.to === 'ready_for_qa' && entry.actorFamily) {
            if (entry.actorFamily === agentFamily) return false
            break
          }
        }
      }
      // Block prior QA families
      const priorQaAgentIds = resolvePriorQaAgentIds(task, history)
      if (agentId && priorQaAgentIds.size > 0) {
        if (priorQaAgentIds.has(agentId)) return false
      } else {
        for (const entry of history) {
          if ((entry.to === 'qa_failed' || entry.to === 'done') && entry.actorFamily) {
            if (entry.actorFamily === agentFamily) return false
          }
        }
      }
    }
  }

  return true
}

// -----------------------------------------------------------------------------
// G9: Pin Validation for Current Stage
// -----------------------------------------------------------------------------

export function injectImplementerFamily(task: DispatchTaskInput, family: string, pinAgent?: DispatchAgentInput): void {
  const t = task as any
  const existing = t.metadata?.routing?.implementerFamily || t.metadata?.implementerFamily
  if (existing && existing.trim()) {
    // If it's already set, do not overwrite it!
    return
  }

  // If pinAgent is provided, ensure they are a dev-capable agent
  if (pinAgent) {
    const isDev = pinAgent.roles.some(
      (r) => r === 'dev' || r === 'frontend_dev' || r === 'backend_dev' || r === 'docs_dev' || r === 'maintenance_dev'
    )
    if (!isDev) {
      return
    }
  }

  if (!t.metadata) {
    t.metadata = {}
  }
  if (!t.metadata.routing) {
    t.metadata.routing = {}
  }
  t.metadata.routing.implementerFamily = family
}

function meetsCapabilityFloor(task: DispatchTaskInput, agent: DispatchAgentInput): boolean {
  return evaluateCapabilityFloor({
    agentId: agent.id,
    agentFamily: agent.family,
    agentScore: agent.tier,
    taskComplexity: task.complexity,
    taskMetadata: (task as { metadata?: Record<string, unknown> }).metadata
  }).eligible
}

export function validatePinForStage(
  task: DispatchTaskInput,
  agent: DispatchAgentInput,
  history: any[],
  allowSodRelaxation = false
): { ok: boolean; reasonCode?: ReasonCode } {
  // G11: Pinned agent must be live
  if (!agent.isLive) {
    return { ok: false, reasonCode: 'no_eligible_agent' }
  }
  // G5: Pinned agent must satisfy required roles
  if (!agentSatisfiesRequiredRoles(agent.roles, task.requiredRoles)) {
    return { ok: false, reasonCode: 'awaiting_role' }
  }
  // G8: Pinned agent must cover the implied stage role
  const impliedRole = getImpliedRoleForReadyStatus(task.status as TaskStatus)
  if (impliedRole && !roleSatisfies(impliedRole, agent.roles)) {
    return { ok: false, reasonCode: 'awaiting_role' }
  }
  // G7: Pinned agent must satisfy SoD
  if (!satisfiesSeparationOfDuties(task, agent.family, task.status, history, allowSodRelaxation, agent.id)) {
    return { ok: false, reasonCode: 'no_eligible_agent' }
  }
  // Capability floor (task 545f9b3e): a pin does not bypass it.
  if (!meetsCapabilityFloor(task, agent)) {
    return { ok: false, reasonCode: 'awaiting_stronger_agent' }
  }
  return { ok: true }
}

// -----------------------------------------------------------------------------
// Main Coordinating Dispatcher Function
// -----------------------------------------------------------------------------

export function dispatch(
  inputs: DispatchInputs,
  options: {
    starvationTtlMs?: number
    allowSodRelaxation?: boolean
  } = {}
): DispatchResult {
  const now = inputs.clock.getTime()
  const starvationTtl = options.starvationTtlMs || 6 * 60 * 60 * 1000 // 6 hours

  const invalidPinsToClear: string[] = []
  const holds: DispatchHold[] = []
  const candidates: ScoredPair[] = []

  const liveAgents = inputs.agents.filter((a) => a.isLive)

  // 1. Process held tasks and G13 Starvation check first
  const activeTasks: DispatchTaskInput[] = []
  for (const task of inputs.tasks) {
    if (task.status === 'done' || task.status === 'cancelled') {
      continue
    }

    // G2: Not draft
    if (task.status === 'draft') {
      continue
    }

    // G13: Starvation hold
    const updatedAtTime = new Date(task.updatedAt).getTime()
    if (now - updatedAtTime > starvationTtl) {
      const decision: DispatchDecision = {
        at: inputs.clock.toISOString(),
        outcome: 'escalated',
        taskId: task.id,
        reasonCode: 'escalate_to_lead',
        candidatesConsidered: 0,
        notes: `Task has been held at status "${task.status}" for more than ${Math.floor(starvationTtl / 3600000)}h without resolution. Escalating to lead.`
      }
      holds.push({ taskId: task.id, reasonCode: 'escalate_to_lead', decision })
      continue
    }

    // G3: Workflow Phase / executionReady gate
    if (!task.executionReady) {
      const decision: DispatchDecision = {
        at: inputs.clock.toISOString(),
        outcome: 'held',
        taskId: task.id,
        reasonCode: 'awaiting_workflow_gate',
        candidatesConsidered: 0,
        blockers: { gate: 'Parent summary task is not in execution phase or executionReady is false' }
      }
      holds.push({ taskId: task.id, reasonCode: 'awaiting_workflow_gate', decision })
      continue
    }

    const releasePolicy = task.status === 'ready'
      ? evaluateReleaseDispatchPolicy({
          executionMode: task.releaseExecutionMode ?? null,
          taskReleaseExecution: task.releaseExecution ?? null
        })
      : { eligible: true as const }
    if (!releasePolicy.eligible) {
      const reasonCode = releasePolicy.reasonCode as ReasonCode
      const decision: DispatchDecision = {
        at: inputs.clock.toISOString(),
        outcome: 'held',
        taskId: task.id,
        reasonCode,
        candidatesConsidered: 0,
        blockers: { gate: releasePolicy.detail || 'Release execution policy holds this task.' }
      }
      holds.push({ taskId: task.id, reasonCode, decision })
      continue
    }

    // G4: Dependencies satisfied
    if (task.dependentCount === -1) {
      // In the caller mapping, we set dependentCount = -1 to denote blocked
      const decision: DispatchDecision = {
        at: inputs.clock.toISOString(),
        outcome: 'held',
        taskId: task.id,
        reasonCode: 'awaiting_dependency',
        candidatesConsidered: 0
      }
      holds.push({ taskId: task.id, reasonCode: 'awaiting_dependency', decision })
      continue
    }

    // G10: Explicit operator gate
    // Papped from requiredActor == 'operator'
    if (task.ownerAgent === 'human' && task.preferredFamily === 'operator') {
      const decision: DispatchDecision = {
        at: inputs.clock.toISOString(),
        outcome: 'held',
        taskId: task.id,
        reasonCode: 'awaiting_operator',
        candidatesConsidered: 0,
        notes: 'Operator action required.'
      }
      holds.push({ taskId: task.id, reasonCode: 'awaiting_operator', decision })
      continue
    }

    // G9: Pin Validation for Current Stage
    if (task.assignedAgentId) {
      const pinAgent = inputs.agents.find((a) => a.id === task.assignedAgentId)
      if (!pinAgent) {
        // Pinned agent is not registered in the workspace!
        invalidPinsToClear.push(task.id)
        const decision: DispatchDecision = {
          at: inputs.clock.toISOString(),
          outcome: 'held',
          taskId: task.id,
          reasonCode: 'invalid_assignment_for_stage',
          candidatesConsidered: 0,
          notes: 'Pinned agent is not registered. Direct pin cleared.'
        }
        holds.push({ taskId: task.id, reasonCode: 'invalid_assignment_for_stage', decision })
        continue
      }

      // Cast metadata to resolve prior histories
      const metadata = (task as any).metadata || {}
      const history = metadata?.execution?.history || []
      const allowSod =
        allowsSodRelaxation(metadata) ||
        options.allowSodRelaxation ||
        (liveAgents.length === 1 && liveAgents[0]?.id === pinAgent.id)

      // 1. Role match (G5)
      const impliedRole = getImpliedRoleForReadyStatus(task.status as TaskStatus)
      const isReviewOrQa = impliedRole === 'reviewer' || impliedRole === 'qa'
      if (!isReviewOrQa && !agentSatisfiesRequiredRoles(pinAgent.roles, task.requiredRoles)) {
        injectImplementerFamily(task, pinAgent.family, pinAgent)
        invalidPinsToClear.push(task.id)
        const decision: DispatchDecision = {
          at: inputs.clock.toISOString(),
          outcome: 'held',
          taskId: task.id,
          reasonCode: 'invalid_assignment_for_stage',
          candidatesConsidered: 0,
          notes: 'Pinned agent does not satisfy requiredRoles. Direct pin cleared.'
        }
        holds.push({ taskId: task.id, reasonCode: 'invalid_assignment_for_stage', decision })
        continue
      }

      // 2. Stage role (G8)
      if (impliedRole && !roleSatisfies(impliedRole, pinAgent.roles)) {
        injectImplementerFamily(task, pinAgent.family, pinAgent)
        invalidPinsToClear.push(task.id)
        const decision: DispatchDecision = {
          at: inputs.clock.toISOString(),
          outcome: 'held',
          taskId: task.id,
          reasonCode: 'invalid_assignment_for_stage',
          candidatesConsidered: 0,
          notes: 'Pinned agent does not cover implied status stage role. Direct pin cleared.'
        }
        holds.push({ taskId: task.id, reasonCode: 'invalid_assignment_for_stage', decision })
        continue
      }

      // 3. SoD (G7)
      if (!satisfiesSeparationOfDuties(task, pinAgent.family, task.status, history, allowSod, pinAgent.id)) {
        injectImplementerFamily(task, pinAgent.family, pinAgent)
        invalidPinsToClear.push(task.id)
        const decision: DispatchDecision = {
          at: inputs.clock.toISOString(),
          outcome: 'held',
          taskId: task.id,
          reasonCode: 'invalid_assignment_for_stage',
          candidatesConsidered: 0,
          notes: 'Pinned agent family violates Separation of Duties (SoD). Direct pin cleared.'
        }
        holds.push({ taskId: task.id, reasonCode: 'invalid_assignment_for_stage', decision })
        continue
      }

      // If the agent is dead or expired, clear the pin!
      if (pinAgent.status === 'expired' || pinAgent.status === 'transport_dead') {
        injectImplementerFamily(task, pinAgent.family, pinAgent)
        invalidPinsToClear.push(task.id)
        const decision: DispatchDecision = {
          at: inputs.clock.toISOString(),
          outcome: 'held',
          taskId: task.id,
          reasonCode: 'invalid_assignment_for_stage',
          candidatesConsidered: 0,
          notes: `Pinned agent is ${pinAgent.status}. Direct pin cleared.`
        }
        holds.push({ taskId: task.id, reasonCode: 'invalid_assignment_for_stage', decision })
        continue
      }

      // If roles and SoD are valid, but the agent is simply offline (not live):
      // We do NOT clear the pin. We just hold the task awaiting their return.
      if (!pinAgent.isLive) {
        const decision: DispatchDecision = {
          at: inputs.clock.toISOString(),
          outcome: 'held',
          taskId: task.id,
          reasonCode: 'no_eligible_agent',
          candidatesConsidered: 0,
          notes: 'Pinned agent is offline. Awaiting agent liveness.'
        }
        holds.push({ taskId: task.id, reasonCode: 'no_eligible_agent', decision })
        continue
      }
    }

    activeTasks.push(task)
  }

  // 2. Evaluate eligible pairs for active tasks
  const selectionPoolTasks: DispatchTaskInput[] = []
  for (const task of activeTasks) {
    const metadata = (task as any).metadata || {}
    const history = metadata?.execution?.history || []
    const allowSod = allowsSodRelaxation(metadata) || options.allowSodRelaxation || liveAgents.length === 1

    const impliedRole = getImpliedRoleForReadyStatus(task.status as TaskStatus)
    const isReviewOrQa = impliedRole === 'reviewer' || impliedRole === 'qa'

    const pinAgentId = task.assignedAgentId
    const activePinAgent = pinAgentId ? liveAgents.find((a) => a.id === pinAgentId) : undefined

    const eligibleAgents = liveAgents.filter((agent) => {
      // If valid direct pin exists, only that agent is eligible
      if (activePinAgent && agent.id !== activePinAgent.id) {
        return false
      }

      // G5: role match
      if (!isReviewOrQa && !agentSatisfiesRequiredRoles(agent.roles, task.requiredRoles)) {
        return false
      }

      // G8: stage role match
      if (impliedRole && !roleSatisfies(impliedRole, agent.roles)) {
        return false
      }

      // G7: Separation of duties
      if (!satisfiesSeparationOfDuties(task, agent.family, task.status, history, allowSod, agent.id)) {
        return false
      }

      // G12: capacity
      if (agent.inProgressCount >= agent.maxParallel) {
        return false
      }

      if (!meetsCapabilityFloor(task, agent)) {
        return false
      }

      // Local Gemini blocklist: complexity >= 2 and gemini family and dev/backend_dev/frontend_dev task
      const impliedRoleForReady = getImpliedRoleForReadyStatus(task.status as TaskStatus)
      const isDevTask = !impliedRoleForReady || impliedRoleForReady === 'dev'
      if (isDevTask && agent.family === 'gemini' && task.complexity >= 2) {
        return false
      }

      return true
    })

    if (eligibleAgents.length === 0) {
      // Determine hold reason
      const hasAnyLiveWithRoles = liveAgents.some((agent) => {
        return (
          (isReviewOrQa || agentSatisfiesRequiredRoles(agent.roles, task.requiredRoles)) &&
          (!impliedRole || roleSatisfies(impliedRole, agent.roles))
        )
      })

      const onlyUnderqualified = hasAnyLiveWithRoles && liveAgents.some((agent) =>
        (isReviewOrQa || agentSatisfiesRequiredRoles(agent.roles, task.requiredRoles)) &&
        (!impliedRole || roleSatisfies(impliedRole, agent.roles)) &&
        !meetsCapabilityFloor(task, agent)
      )
      const reasonCode: ReasonCode = onlyUnderqualified
        ? 'awaiting_stronger_agent'
        : hasAnyLiveWithRoles ? 'no_eligible_agent' : 'awaiting_role'
      const decision: DispatchDecision = {
        at: inputs.clock.toISOString(),
        outcome: 'held',
        taskId: task.id,
        reasonCode,
        candidatesConsidered: 0,
        notes: onlyUnderqualified
          ? `Live agents hold the role, but none reaches task complexity ${task.complexity}.`
          : hasAnyLiveWithRoles
            ? 'No eligible live agent satisfies the Separation of Duties criteria.'
            : 'No live agent has the required roles for this stage.'
      }
      holds.push({ taskId: task.id, reasonCode, decision })
      continue
    }

    selectionPoolTasks.push(task)

    // Score eligible pairs
    for (const agent of eligibleAgents) {
      const score = scoreTaskAgentPair(task, agent, inputs.clock)
      candidates.push({
        task,
        agent,
        fit: score.fit,
        breakdown: score
      })
    }
  }

  // 3. Apply Downward Fence
  const { kept } = applyFence(candidates, inputs.agents)

  // 3b. Specialisation dominance: a surviving exact-role candidate removes the
  // dev-umbrella generalists for that task (task 87c39fef).
  const ranked = filterPairsBySpecialisationDominance(kept)

  // 4. Select assignments
  const selectionResult = selectAssignments(ranked, selectionPoolTasks)

  // 5. Combine holdings
  const finalHolds = [...holds, ...selectionResult.holds]

  return {
    selections: selectionResult.selections,
    holds: finalHolds,
    invalidPinsToClear
  }
}
