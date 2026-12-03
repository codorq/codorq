/**
 * Dispatcher scoring formula (spec §3.C).
 *
 * Pure function — no side-effects. Extends the original `computeTaskFitScore`
 * from capability-router.ts with ageBoost, directBoost, familyBoost, and
 * slackPenalty.
 */

import type { DispatchTaskInput, DispatchAgentInput, ScoreBreakdown } from './types.js'
import {
  W_TIER_MATCH,
  W_PRIORITY,
  W_CRITICAL_PATH,
  W_UNBLOCK,
  W_AGE_BOOST,
  W_DIRECT_BOOST,
  W_FAMILY_BOOST,
  W_HANDOFF_BOOST,
  AGE_BOOST_HORIZON_HOURS,
  AGE_BOOST_CAP,
  SLACK_PENALTY_PER_TASK,
} from './weights.js'

/** Clamp value to [lo, hi]. */
function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value))
}

/**
 * Score a single (task, agent) pair.
 *
 * Returns the full breakdown so decisions are explainable.
 */
export function scoreTaskAgentPair(
  task: DispatchTaskInput,
  agent: DispatchAgentInput,
  clock: Date
): ScoreBreakdown {
  // --- individual components ---
  const tierDiff = Math.abs(agent.tier - task.complexity)
  const tierMatchScore = Math.max(0, 5 - tierDiff) / 5

  const priorityScore = (4 - clamp(task.priority, 0, 4)) / 4

  const criticalPathScore = task.criticalPath ? 1 : 0

  const unblockScore = Math.min(task.dependentCount / 10, 1)

  const hoursSinceUpdate =
    (clock.getTime() - new Date(task.updatedAt).getTime()) / (1000 * 60 * 60)
  const ageBoost = Math.min(
    Math.max(0, hoursSinceUpdate) / AGE_BOOST_HORIZON_HOURS,
    AGE_BOOST_CAP
  )

  const directBoost = task.assignedAgentId === agent.id ? 1 : 0

  const familyBoost = task.preferredFamily === agent.family ? 0.25 : 0

  const handoffBoost =
    task.status === 'ready_for_review' || task.status === 'ready_for_qa' ? 1 : 0

  const slackPenalty = Math.max(0, agent.inProgressCount) * SLACK_PENALTY_PER_TASK

  // --- composite fit ---
  const fit =
    W_TIER_MATCH * tierMatchScore +
    W_PRIORITY * priorityScore +
    W_CRITICAL_PATH * criticalPathScore +
    W_UNBLOCK * unblockScore +
    W_AGE_BOOST * ageBoost +
    W_DIRECT_BOOST * directBoost +
    W_FAMILY_BOOST * familyBoost +
    W_HANDOFF_BOOST * handoffBoost -
    slackPenalty

  return {
    fit,
    priorityScore,
    criticalPathScore,
    unblockScore,
    tierMatchScore,
    ageBoost,
    directBoost,
    familyBoost,
    handoffBoost,
    slackPenalty,
  }
}
