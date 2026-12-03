import { agentSatisfiesRequiredRoles, type AgentRole } from '../agents.js'
import {
  FALLBACK_CAPABILITY_TIER,
  buildAgentScore,
  capabilityLookupModels,
  effectiveCapabilityRowTier,
  variantCapabilityTier,
  normalizeCapabilityTier,
  defaultHarnessTierForFamily,
  type AgentCapabilityRow
} from '../db/capability.js'
import { readStringValue, normalizeAgentRoles } from './metadata-utils.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { TaskRecord } from './task-record-types.js'

export interface AgentTierEntry {
  id: string
  roles: AgentRole[]
  tier: number
  isIdle: boolean
}

export interface RebalanceRecommendation {
  taskId: string
  taskTitle: string
  taskComplexity: number
  assignedAgentId: string
  assignedAgentDisplayName: string
  assignedAgentTier: number
  suggestedAgents: Array<{ agentId: string; displayName: string; tier: number }>
}

/**
 * Scores how well an agent of the given tier fits a task.
 * Higher score = better fit. Weights: tier-match (2×), priority (1×),
 * critical-path (1×), unblocking downstream (0.5×).
 */
export function computeTaskFitScore(
  agentTier: number,
  taskComplexity: number,
  taskPriority: number,
  dependentCount: number,
  isCriticalPath: boolean
): number {
  const tierDiff = Math.abs(agentTier - taskComplexity)
  const tierMatchScore = Math.max(0, 5 - tierDiff) / 5
  // Priority: 0 (highest) to 4 (lowest). Score: 1.0 (P0) to 0.0 (P4).
  const priorityScore = (4 - Math.max(0, Math.min(4, taskPriority))) / 4
  const criticalPathScore = isCriticalPath ? 1 : 0
  const unblockingScore = Math.min(dependentCount / 10, 1)
  return tierMatchScore * 2 + priorityScore + criticalPathScore + unblockingScore * 0.5
}

/**
 * Returns true if the workspace has at least one live idle agent that could
 * handle the task at a lower tier, triggering the downward fence.
 * fenceDelta > 0 required; agentTier - taskComplexity must be >= fenceDelta.
 */
export function hasLowerTierIdleAgent(
  agentTier: number,
  taskComplexity: number,
  taskRequiredRoles: AgentRole[],
  fenceDelta: number,
  liveIdleAgents: AgentTierEntry[]
): boolean {
  if (fenceDelta <= 0 || agentTier - taskComplexity < fenceDelta) return false
  return liveIdleAgents.some(
    (agent) =>
      agent.tier >= taskComplexity &&
      agent.tier < agentTier &&
      agent.isIdle &&
      agentSatisfiesRequiredRoles(agent.roles, taskRequiredRoles)
  )
}

type CapabilityRoutingRow = Pick<AgentCapabilityRow, 'family' | 'model' | 'capabilityTier' | 'status'> &
  Partial<Pick<AgentCapabilityRow, 'notes' | 'manualOverride' | 'tierEdited'>>

export function capabilityTierMapFrom(rows: CapabilityRoutingRow[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const row of rows) {
    if (row.status === 'active') out.set(`${row.family}::${row.model}`, effectiveCapabilityRowTier(row.family, row.model, row))
  }
  return out
}

export function resolveAgentTierFromMap(agent: Pick<AgentInstanceRecord, 'family' | 'model' | 'metadata'>, tiers: Map<string, number>): number {
  return resolveAgentScoreFromMap(agent, tiers).effectiveTier
}

export function resolveAgentRoutingScoreFromMap(agent: Pick<AgentInstanceRecord, 'family' | 'model' | 'metadata'>, tiers: Map<string, number>): number {
  return resolveAgentScoreFromMap(agent, tiers).effectiveScore
}

function resolveModelTierFromMap(family: string, model: string | null | undefined, tiers: Map<string, number>): number {
  if (!model) return FALLBACK_CAPABILITY_TIER
  for (const lookupModel of capabilityLookupModels(family, model)) {
    const tier = tiers.get(`${family}::${lookupModel}`)
    if (tier !== undefined) return tier
  }
  return variantCapabilityTier(family, model) ?? FALLBACK_CAPABILITY_TIER
}

function resolveAgentScoreFromMap(agent: Pick<AgentInstanceRecord, 'family' | 'model' | 'metadata'>, tiers: Map<string, number>) {
  const modelTier = resolveModelTierFromMap(agent.family, agent.model, tiers)
  return buildAgentScore({
    modelTier,
    harnessTier: defaultHarnessTierForFamily(agent.family),
    effortLevel: readStringValue(agent.metadata?.effortLevel) || readStringValue(agent.metadata?.effort)
  })
}

export function taskRequiredRolesForCapability(task: Pick<TaskRecord, 'metadata'>): AgentRole[] {
  const requiredRoles = normalizeAgentRoles(task.metadata?.requiredRoles)
  return requiredRoles.length > 0 ? requiredRoles : ['dev']
}

export const CAPABILITY_FLOOR_REFUSAL = 'capability_below_task_complexity'

// An explicit, attributable exception to the capability floor for one agent on one task. A lane pin
// or assignment is routine routing and never implies it; only a lead or operator may write it
// (enforced where task metadata is updated), and every use is recorded on the decision.
export interface CapabilityFloorOverride {
  agentId: string
  authorizedBy: string
  reason: string
}

export function readCapabilityFloorOverride(metadata: Record<string, unknown> | null | undefined): CapabilityFloorOverride | undefined {
  const raw = metadata?.capabilityFloorOverride
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const entry = raw as Record<string, unknown>
  const agentId = readStringValue(entry.agentId)
  const authorizedBy = readStringValue(entry.authorizedBy)
  const reason = readStringValue(entry.reason)
  return agentId && authorizedBy && reason ? { agentId, authorizedBy, reason } : undefined
}

// A capabilityFloorOverride admits mechanical execution of an approved plan, never the final sign-off:
// on P0 and security work the agent that moves the task to done must meet the floor on its own
// (QA 3ae42f8a).
export function requiresQualifiedFinalSignoff(task: { priority?: number | null; tags?: string[] | null }): boolean {
  return task.priority === 0 || Boolean(task.tags?.includes('security'))
}

// Protect the stored policy as well as its numeric floor: removing the final P0/security
// marker first must not prepare a later unverified downgrade.
export function weakensProtectedCapabilityFloor(
  current: { priority?: number | null; tags?: string[] | null; complexity?: number | null },
  requested: { priority?: number; tags?: string[]; complexity?: number }
): boolean {
  const next = { priority: requested.priority ?? current.priority, tags: requested.tags ?? current.tags }
  const protectedBefore = requiresQualifiedFinalSignoff(current)
  const protectedAfter = requiresQualifiedFinalSignoff(next)
  return (protectedBefore && !protectedAfter) ||
    ((protectedBefore || protectedAfter) && requested.complexity !== undefined &&
      requested.complexity < (current.complexity ?? FALLBACK_CAPABILITY_TIER))
}

// The complexity a task_update is floor-checked against. A requested complexity only raises it, so
// the call that claims, assigns or signs off cannot also lower its own floor (finding 51931886).
export function capabilityFloorComplexity(stored: number | null | undefined, requested: number | null | undefined): number {
  const floor = stored ?? FALLBACK_CAPABILITY_TIER
  return requested == null ? floor : Math.max(floor, requested)
}

export type CapabilityFloorDecision =
  | { eligible: true; override?: CapabilityFloorOverride }
  | { eligible: false; reason: typeof CAPABILITY_FLOOR_REFUSAL; required: number; actual: number }

// The one capability-floor rule for every stage and every path (scheduler wake, dispatcher, direct
// assignment, claim): an agent below the task complexity does not implement, review or QA it
// (task 545f9b3e). Human actors take work deliberately and are not tiered.
export function evaluateCapabilityFloor(input: {
  agentId: string
  agentFamily: string
  agentScore: number
  taskComplexity: number | null | undefined
  taskMetadata: Record<string, unknown> | null | undefined
}): CapabilityFloorDecision {
  if (input.agentFamily === 'human') return { eligible: true }
  const required = input.taskComplexity ?? FALLBACK_CAPABILITY_TIER
  // Compared as the integer effective tier whatever the caller passes, so a fractional routing score
  // (scheduler, claims) and an already-rounded dispatcher tier cannot disagree at a boundary
  // (finding c8de40f8): 4.7 is tier 5 on every path.
  const actual = normalizeCapabilityTier(input.agentScore)
  if (actual >= required) return { eligible: true }
  const override = readCapabilityFloorOverride(input.taskMetadata)
  if (override && override.agentId === input.agentId) return { eligible: true, override }
  return { eligible: false, reason: CAPABILITY_FLOOR_REFUSAL, required, actual }
}
