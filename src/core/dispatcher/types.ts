/**
 * Dispatcher core types.
 *
 * Pure data definitions consumed by the scoring, fence, and selection stages.
 * No side-effects — the caller is responsible for reads/writes.
 */

import type { AgentRole } from '../../agents.js'

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** Minimal task record the dispatcher needs. */
export interface DispatchTaskInput {
  id: string
  title: string
  status: string
  priority: number          // 0 (P0, highest) … 4 (P4, lowest)
  complexity: number        // 1 … 5
  updatedAt: string         // ISO-8601

  requiredRoles: AgentRole[]
  preferredFamily?: string
  assignedAgentId?: string
  ownerAgent?: string

  /** true when on the longest blocking chain to a release-blocker leaf */
  criticalPath: boolean
  /** Number of tasks that directly depend on this one. */
  dependentCount: number
  /** true when the workflow gate allows execution. */
  executionReady: boolean
  /** Resolved release state; null means Backlog. Informational only — it must not gate dispatch. */
  releaseState?: 'planned' | 'active' | 'released' | 'cancelled' | null
  /** Resolved release execution mode; null means Backlog. This is the release gate. */
  releaseExecutionMode?: 'planning_only' | 'selective' | 'open' | null
  /** Task-level release opt-in; null means `inherit`. */
  releaseExecution?: 'inherit' | 'allow_early' | 'hold' | null
}

/** Minimal agent record the dispatcher needs. */
export interface DispatchAgentInput {
  id: string
  family: string
  model: string
  roles: AgentRole[]
  tier: number              // 1 (weakest) … 5 (strongest)
  isLive: boolean
  status?: string
  isIdle: boolean
  inProgressCount: number
  maxParallel: number       // default 1
}

/** Top-level inputs for a single dispatch call. */
export interface DispatchInputs {
  tasks: DispatchTaskInput[]
  agents: DispatchAgentInput[]
  clock: Date
}

// ---------------------------------------------------------------------------
// Score breakdown
// ---------------------------------------------------------------------------

export interface ScoreBreakdown {
  fit: number
  priorityScore: number
  criticalPathScore: number
  unblockScore: number
  tierMatchScore: number
  ageBoost: number
  directBoost: number
  familyBoost: number
  handoffBoost: number
  slackPenalty: number
  fenceDelta?: number
  fenceOverridden?: boolean
}

// ---------------------------------------------------------------------------
// Reason codes
// ---------------------------------------------------------------------------

export const REASON_CODES = [
  'ok',
  'awaiting_stronger_agent',
  'awaiting_operator',
  'awaiting_dependency',
  'awaiting_workflow_gate',
  'release_not_active',
  'release_planning_only',
  'release_selective_not_opted',
  'release_task_held',
  'awaiting_role',
  'escalate_to_lead',
  'fence_protected_strong_agent',
  'fence_overridden_for_urgency',
  'invalid_assignment_for_stage',
  'no_eligible_agent',
] as const

export type ReasonCode = (typeof REASON_CODES)[number]

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

export type DispatchOutcome = 'assigned' | 'held' | 'escalated'

export interface DispatchDecision {
  at: string                               // ISO timestamp
  outcome: DispatchOutcome
  taskId: string
  agentId?: string                         // when assigned
  reasonCode: ReasonCode
  scoreBreakdown?: ScoreBreakdown
  candidatesConsidered: number
  topAlternative?: { agentId: string; fit: number }
  blockers?: { dependsOn?: string[]; gate?: string }
  notes?: string
}

// ---------------------------------------------------------------------------
// Selections and holds
// ---------------------------------------------------------------------------

/** A concrete assignment decision for one (task, agent) pair. */
export interface DispatchSelection {
  taskId: string
  agentId: string
  fit: number
  scoreBreakdown: ScoreBreakdown
  decision: DispatchDecision
}

/** A task that could not be assigned in this round. */
export interface DispatchHold {
  taskId: string
  reasonCode: ReasonCode
  decision: DispatchDecision
}

// ---------------------------------------------------------------------------
// Scored pair (internal intermediate)
// ---------------------------------------------------------------------------

/** Internal: a scored (task, agent) candidate pair. */
export interface ScoredPair {
  task: DispatchTaskInput
  agent: DispatchAgentInput
  fit: number
  breakdown: ScoreBreakdown
}
