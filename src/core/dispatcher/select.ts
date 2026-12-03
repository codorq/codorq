import { requiredRolesSpecificity } from '../../agents.js'
import { evaluateReleaseDispatchPolicy } from '../releases.js'
/**
 * Deterministic selection and tie-breaking (spec §3.E).
 *
 * Groups surviving scored pairs by agent, picks each agent's best task, then
 * walks the sorted list assigning top-to-top.  Unassigned tasks emit holds.
 */

import type {
  DispatchTaskInput,
  ScoredPair,
  DispatchSelection,
  DispatchHold,
  DispatchDecision,
  ReasonCode,
} from './types.js'

export interface SelectionResult {
  selections: DispatchSelection[]
  holds: DispatchHold[]
}

// ---------------------------------------------------------------------------
// Tie-break comparator (spec §3.E, items 1–6)
// ---------------------------------------------------------------------------

/**
 * Compare two scored pairs for deterministic ordering.
 * Negative = a wins, positive = b wins.
 */
function comparePairs(a: ScoredPair, b: ScoredPair): number {
  // 1. fit DESC
  if (b.fit !== a.fit) return b.fit - a.fit
  // 2. priority ASC (lower = higher priority)
  if (a.task.priority !== b.task.priority) return a.task.priority - b.task.priority
  // 3. criticalPath DESC (true > false)
  const cpA = a.task.criticalPath ? 1 : 0
  const cpB = b.task.criticalPath ? 1 : 0
  if (cpB !== cpA) return cpB - cpA
  // 4. unblockScore DESC
  if (b.breakdown.unblockScore !== a.breakdown.unblockScore)
    return b.breakdown.unblockScore - a.breakdown.unblockScore
  // 5. updatedAt ASC (oldest first)
  if (a.task.updatedAt !== b.task.updatedAt)
    return a.task.updatedAt < b.task.updatedAt ? -1 : 1
  // 6. task.id ASC (deterministic)
  return a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0
}

// ---------------------------------------------------------------------------
// Hold reason inference
// ---------------------------------------------------------------------------

function inferHoldReason(task: DispatchTaskInput): ReasonCode {
  // Order matters — more specific reasons first
  if (!task.executionReady) return 'awaiting_workflow_gate'
  if (task.status === 'ready') {
    const policy = evaluateReleaseDispatchPolicy({
      executionMode: task.releaseExecutionMode ?? null,
      taskReleaseExecution: task.releaseExecution ?? null
    })
    if (!policy.eligible && policy.reasonCode) return policy.reasonCode
  }
  return 'no_eligible_agent'
}

// ---------------------------------------------------------------------------
// Decision builder helpers
// ---------------------------------------------------------------------------

function buildAssignedDecision(
  pair: ScoredPair,
  candidatesConsidered: number,
  topAlt?: { agentId: string; fit: number },
  notes?: string
): DispatchDecision {
  const reasonCode: ReasonCode =
    pair.breakdown.fenceOverridden ? 'fence_overridden_for_urgency' : 'ok'
  return {
    at: new Date().toISOString(),
    outcome: 'assigned',
    taskId: pair.task.id,
    agentId: pair.agent.id,
    reasonCode,
    scoreBreakdown: pair.breakdown,
    candidatesConsidered,
    topAlternative: topAlt,
    notes,
  }
}

function buildHoldDecision(
  task: DispatchTaskInput,
  reasonCode: ReasonCode,
  candidatesConsidered: number
): DispatchDecision {
  return {
    at: new Date().toISOString(),
    outcome: reasonCode === 'escalate_to_lead' ? 'escalated' : 'held',
    taskId: task.id,
    reasonCode,
    candidatesConsidered,
  }
}

// ---------------------------------------------------------------------------
// Select
// ---------------------------------------------------------------------------

/**
 * Deterministic selection from fenced scored pairs.
 *
 * 1. Group pairs by agent; for each agent keep only their highest-fit task.
 * 2. Sort the per-agent-best list by the tie-break comparator.
 * 3. Walk the list assigning top-to-top, skipping tasks already taken.
 * 4. Any task with no eligible pair emits a hold.
 */
/**
 * Specialisation dominance (task 87c39fef): among the scored candidates for one
 * task, an agent holding the exact required role outranks one eligible only via
 * the 'dev' umbrella, unconditionally — the generalist is not considered while a
 * specialist candidate exists for that task. Applied after the capability fence
 * so a fenced-out specialist cannot shadow the surviving generalist.
 */
export function filterPairsBySpecialisationDominance(pairs: ScoredPair[]): ScoredPair[] {
  const bestByTask = new Map<string, number>()
  for (const pair of pairs) {
    const specificity = requiredRolesSpecificity(pair.agent.roles, pair.task.requiredRoles)
    const best = bestByTask.get(pair.task.id)
    if (best === undefined || specificity > best) bestByTask.set(pair.task.id, specificity)
  }
  return pairs.filter(
    (pair) => requiredRolesSpecificity(pair.agent.roles, pair.task.requiredRoles) >= (bestByTask.get(pair.task.id) ?? 0)
  )
}

export function selectAssignments(
  pairs: ScoredPair[],
  allTasks: DispatchTaskInput[]
): SelectionResult {
  if (pairs.length === 0) {
    // Every task is a hold
    const holds: DispatchHold[] = allTasks.map((t) => {
      const rc = inferHoldReason(t)
      return { taskId: t.id, reasonCode: rc, decision: buildHoldDecision(t, rc, 0) }
    })
    return { selections: [], holds }
  }

  // --- Step 1: per-agent best task ---
  const bestByAgent = new Map<string, ScoredPair>()
  // also track all pairs per task for candidatesConsidered / topAlternative
  const pairsByTask = new Map<string, ScoredPair[]>()

  for (const p of pairs) {
    // Track per-task
    let list = pairsByTask.get(p.task.id)
    if (!list) { list = []; pairsByTask.set(p.task.id, list) }
    list.push(p)

    // Track per-agent (keep highest fit)
    const existing = bestByAgent.get(p.agent.id)
    if (!existing || comparePairs(p, existing) < 0) {
      bestByAgent.set(p.agent.id, p)
    }
  }

  // --- Step 2: sort agent-best list ---
  const agentBestList = Array.from(bestByAgent.values())
  agentBestList.sort(comparePairs)

  // --- Step 3: walk and assign ---
  const assignedTaskIds = new Set<string>()
  const assignedAgentIds = new Set<string>()
  const selections: DispatchSelection[] = []

  for (const pair of agentBestList) {
    if (assignedTaskIds.has(pair.task.id)) continue
    if (assignedAgentIds.has(pair.agent.id)) continue

    const taskPairs = pairsByTask.get(pair.task.id) ?? []
    const candidatesConsidered = taskPairs.length

    // Find top alternative (second-best agent for this task)
    const sortedForTask = [...taskPairs].sort(comparePairs)
    const topAlt =
      sortedForTask.length > 1 && sortedForTask[0].agent.id === pair.agent.id
        ? { agentId: sortedForTask[1].agent.id, fit: sortedForTask[1].fit }
        : sortedForTask.length > 1 && sortedForTask[0].agent.id !== pair.agent.id
          ? { agentId: sortedForTask[0].agent.id, fit: sortedForTask[0].fit }
          : undefined

    const fenceNote = pair.breakdown.fenceOverridden
      ? 'fence_overridden_for_urgency'
      : undefined

    const decision = buildAssignedDecision(pair, candidatesConsidered, topAlt, fenceNote)

    selections.push({
      taskId: pair.task.id,
      agentId: pair.agent.id,
      fit: pair.fit,
      scoreBreakdown: pair.breakdown,
      decision,
    })

    assignedTaskIds.add(pair.task.id)
    assignedAgentIds.add(pair.agent.id)
  }

  // --- Step 4: holds for unassigned tasks ---
  const holds: DispatchHold[] = []
  for (const task of allTasks) {
    if (assignedTaskIds.has(task.id)) continue
    const taskPairs = pairsByTask.get(task.id) ?? []
    const rc = taskPairs.length > 0 ? 'no_eligible_agent' as ReasonCode : inferHoldReason(task)
    holds.push({
      taskId: task.id,
      reasonCode: rc,
      decision: buildHoldDecision(task, rc, taskPairs.length),
    })
  }

  return { selections, holds }
}
