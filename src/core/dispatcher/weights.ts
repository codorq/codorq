/**
 * Dispatcher scoring weights.
 *
 * All tuneable constants live here so they can be adjusted without touching
 * the algorithm.  Matches spec §3.C and §3.D.
 */

// ---- Scoring weights (§3.C) ----

/** Weight for tier-match component. */
export const W_TIER_MATCH = 2.0

/** Weight for priority component. */
export const W_PRIORITY = 1.5

/** Weight for critical-path flag. */
export const W_CRITICAL_PATH = 1.0

/** Weight for downstream unblock impact. */
export const W_UNBLOCK = 0.5

/** Weight for anti-starvation age boost. */
export const W_AGE_BOOST = 1.0

/** Weight for direct assignment boost. */
export const W_DIRECT_BOOST = 3.0

/** Weight for preferred family boost. */
export const W_FAMILY_BOOST = 0.25

/**
 * Weight for in-flight lifecycle-handoff boost (AC10). Tasks already in a
 * review/QA handoff stage outrank fresh ready backlog of equal/lower priority,
 * so in-flight work flows through dev/review/QA instead of stalling. Kept below
 * one priority step (W_PRIORITY * 0.25 = 0.375) so a genuinely higher-priority
 * fresh task still wins.
 */
export const W_HANDOFF_BOOST = 0.3

// ---- Age boost cap ----

/** Maximum hours before age boost saturates. */
export const AGE_BOOST_HORIZON_HOURS = 48

/** Maximum value the age boost can reach. */
export const AGE_BOOST_CAP = 0.5

// ---- Slack penalty ----

/** Penalty per in-progress task on an agent. */
export const SLACK_PENALTY_PER_TASK = 0.5

// ---- Fence (§3.D) ----

/** Minimum tier gap to trigger the downward fence. */
export const FENCE_THRESHOLD = 2
