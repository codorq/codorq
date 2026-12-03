/**
 * Codorq Priority Scale (P0 = Highest, P4 = Lowest)
 */
export const TASK_PRIORITIES = [
  { level: 0, label: 'Critical' },
  { level: 1, label: 'High' },
  { level: 2, label: 'Normal' },
  { level: 3, label: 'Low' },
  { level: 4, label: 'Trivial' },
] as const

export type TaskPriorityLevel = (typeof TASK_PRIORITIES)[number]['level']
export type TaskPriorityLabel = (typeof TASK_PRIORITIES)[number]['label']
export type OperatorPriorityCode = `P${TaskPriorityLevel}`

/**
 * Canonical UI/API priority is 0..4, where 0 is highest. Legacy stored 5
 * still means the former highest urgency and renders as P0.
 */
export function normalizePriorityLevel(level: number | undefined): TaskPriorityLevel {
  if (level === 5) return 0
  if (level === undefined || !Number.isFinite(level)) return 2
  return Math.max(0, Math.min(4, Math.trunc(level))) as TaskPriorityLevel
}

export function getPriorityCode(level: number | undefined): OperatorPriorityCode {
  return `P${normalizePriorityLevel(level)}` as OperatorPriorityCode
}

/**
 * Maps a numeric level to its string label.
 */
export function getPriorityLabel(level: number): string {
  const found = TASK_PRIORITIES.find(p => p.level === normalizePriorityLevel(level))
  return found?.label ?? 'Normal'
}

/**
 * Returns a short label for priority, e.g. "P0 (Critical)"
 */
export function getPriorityShortLabel(level: number | undefined): string {
  if (level === undefined) return '—'
  const label = getPriorityLabel(level)
  return `${getPriorityCode(level)} (${label})`
}
