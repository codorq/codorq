import { z } from 'zod'

/**
 * Codorq Priority Scale (P0 = Highest, P4 = Lowest)
 * This aligns with industry standards where lower numbers represent higher urgency.
 */
export const TASK_PRIORITIES = [
  { level: 0, label: 'Critical', color: 'red' },
  { level: 1, label: 'High', color: 'orange' },
  { level: 2, label: 'Normal', color: 'blue' },
  { level: 3, label: 'Low', color: 'green' },
  { level: 4, label: 'Trivial', color: 'gray' },
] as const

export const TASK_PRIORITY_LEVELS = [0, 1, 2, 3, 4] as const
export type TaskPriorityLevel = (typeof TASK_PRIORITY_LEVELS)[number]

export const TASK_PRIORITY_LABELS = ['Critical', 'High', 'Normal', 'Low', 'Trivial'] as const
export type TaskPriorityLabel = (typeof TASK_PRIORITY_LABELS)[number]
export type OperatorPriorityCode = `P${TaskPriorityLevel}`

export const TaskPriorityLevelSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4)
])

export const DEFAULT_TASK_PRIORITY: TaskPriorityLevel = 2 // Normal

/**
 * Converts stored priority to canonical rank.
 * Canonical storage is 0..4, where 0 is highest. A legacy stored 5 from
 * the former 1..5 scale is still top urgency and must not fall to the bottom.
 */
export function normalizePriorityLevel(level: number | undefined): TaskPriorityLevel {
  if (level === 5) return 0
  if (level === undefined || !Number.isFinite(level)) return DEFAULT_TASK_PRIORITY
  return Math.max(0, Math.min(4, Math.trunc(level))) as TaskPriorityLevel
}

export function comparePriority(left: number | undefined, right: number | undefined): number {
  return normalizePriorityLevel(left) - normalizePriorityLevel(right)
}

export function getPriorityCode(level: number | undefined): OperatorPriorityCode {
  return `P${normalizePriorityLevel(level)}` as OperatorPriorityCode
}

/**
 * Maps a numeric level to its string label.
 */
export function getPriorityLabel(level: number): TaskPriorityLabel {
  const found = TASK_PRIORITIES.find(p => p.level === normalizePriorityLevel(level))
  return found?.label ?? 'Normal'
}

export function getPriorityShortLabel(level: number | undefined): string {
  if (level === undefined) return '—'
  return `${getPriorityCode(level)} (${getPriorityLabel(level)})`
}

/**
 * Maps a string label back to its numeric level.
 */
export function getPriorityLevelFromLabel(label: string): TaskPriorityLevel {
  const found = TASK_PRIORITIES.find(p => p.label.toLowerCase() === label.toLowerCase())
  return (found?.level ?? DEFAULT_TASK_PRIORITY) as TaskPriorityLevel
}

/**
 * Inverts priority for migration (single-tenant flip).
 * Old: 1 (lowest) .. 5 (highest)
 * New: 4 (lowest) .. 0 (highest)
 * 
 * Mapping:
 * 5 -> 0 (Critical)
 * 4 -> 1 (High)
 * 3 -> 2 (Normal)
 * 2 -> 3 (Low)
 * 1 -> 4 (Trivial)
 */
export function invertPriorityForMigration(oldPriority: number): TaskPriorityLevel {
  const inverted = 5 - oldPriority
  return Math.max(0, Math.min(4, inverted)) as TaskPriorityLevel
}
