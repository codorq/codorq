/**
 * Downward fence — "don't burn the strong agent" (spec §3.D).
 *
 * Drops overqualified agents from the candidate set when a lower-tier idle
 * agent can handle the task. Exception: P0 + criticalPath tasks override the
 * fence and record `fence_overridden_for_urgency`.
 */

import { agentSatisfiesRequiredRoles } from '../../agents.js'
import type { DispatchAgentInput, ScoredPair, ScoreBreakdown } from './types.js'
import { FENCE_THRESHOLD } from './weights.js'

export interface FenceResult {
  /** Pairs that survived the fence. */
  kept: ScoredPair[]
  /** Pairs dropped by the fence. */
  dropped: ScoredPair[]
}

/**
 * Returns true when a live idle agent of lower tier exists that could handle
 * the task.  Port of `hasLowerTierIdleAgent` from capability-router.ts,
 * adapted to operate on `DispatchAgentInput`.
 */
function hasLowerTierIdleCandidate(
  agentTier: number,
  taskComplexity: number,
  taskRequiredRoles: string[],
  agents: DispatchAgentInput[]
): boolean {
  return agents.some(
    (a) =>
      a.tier >= taskComplexity &&
      a.tier < agentTier &&
      a.isIdle &&
      a.isLive &&
      agentSatisfiesRequiredRoles(a.roles, taskRequiredRoles as any)
  )
}

/**
 * Apply the downward fence to a set of scored pairs.
 *
 * For each pair where `agent.tier - task.complexity >= FENCE_THRESHOLD` and a
 * suitable lower-tier idle agent exists, the pair is dropped — unless the task
 * is P0 + criticalPath (urgency override).
 *
 * When the fence is overridden, `breakdown.fenceOverridden` is set to true.
 */
export function applyFence(
  pairs: ScoredPair[],
  allAgents: DispatchAgentInput[]
): FenceResult {
  const kept: ScoredPair[] = []
  const dropped: ScoredPair[] = []

  for (const pair of pairs) {
    const fenceDelta = pair.agent.tier - pair.task.complexity

    if (fenceDelta >= FENCE_THRESHOLD) {
      const lowerExists = hasLowerTierIdleCandidate(
        pair.agent.tier,
        pair.task.complexity,
        pair.task.requiredRoles,
        allAgents
      )

      if (lowerExists) {
        // Check urgency override: P0 + criticalPath
        if (pair.task.priority === 0 && pair.task.criticalPath) {
          // Override the fence — record it
          const updated: ScoreBreakdown = {
            ...pair.breakdown,
            fenceDelta,
            fenceOverridden: true,
          }
          kept.push({ ...pair, breakdown: updated })
        } else {
          // Fence applies — drop this pair
          const updated: ScoreBreakdown = {
            ...pair.breakdown,
            fenceDelta,
            fenceOverridden: false,
          }
          dropped.push({ ...pair, breakdown: updated })
        }
        continue
      }
    }

    // No fence trigger — keep as-is, annotate fenceDelta when significant
    if (fenceDelta > 0) {
      const updated: ScoreBreakdown = { ...pair.breakdown, fenceDelta }
      kept.push({ ...pair, breakdown: updated })
    } else {
      kept.push(pair)
    }
  }

  return { kept, dropped }
}
