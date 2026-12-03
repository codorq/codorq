export const ACTIVE_SKILL_FAMILIES = ['codex', 'claude', 'antigravity'] as const
export type SkillFamily = (typeof ACTIVE_SKILL_FAMILIES)[number]

export function isSkillFamily(value: unknown): value is SkillFamily {
  return typeof value === 'string' && (ACTIVE_SKILL_FAMILIES as readonly string[]).includes(value)
}
