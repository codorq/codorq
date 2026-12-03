/**
 * Codorq task complexity is a 1..5 effort/capability estimate (higher = harder,
 * needs a more capable agent). The runtime's downward fence uses it to steer
 * low-complexity work toward cheaper-tier agents.
 */
const COMPLEXITY_LABELS: Record<number, string> = {
  0: 'Trivial',
  1: 'Trivial',
  2: 'Simple',
  3: 'Moderate',
  4: 'Complex',
  5: 'Very complex'
}

export type TaskComplexityLevel = 0 | 1 | 2 | 3 | 4 | 5

export function normalizeComplexityLevel(level: number | undefined): TaskComplexityLevel {
  if (level === undefined || !Number.isFinite(level)) return 1
  return Math.max(0, Math.min(5, Math.trunc(level))) as TaskComplexityLevel
}

export function getComplexityLabel(level: number | undefined): string {
  if (level === undefined || !Number.isFinite(level)) return '—'
  const clamped = normalizeComplexityLevel(level)
  return `${clamped} (${COMPLEXITY_LABELS[clamped]})`
}
