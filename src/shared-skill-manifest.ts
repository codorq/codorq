import type { SkillFamily } from './shared-skill-families.js'

export const SHARED_SKILL_NAMES = [
  'multi-agent-plan-execution',
  'codorq',
  'codorq-mcp',
  'codorq-lead',
  'codorq-worker',
  'codorq-reviewer',
  'codorq-qa'
] as const

export const FAMILY_SKILL_NAMES: Record<SkillFamily, string[]> = {
  codex: ['codorq-codex'],
  claude: ['codorq-claude'],
  antigravity: ['codorq-antigravity']
}
