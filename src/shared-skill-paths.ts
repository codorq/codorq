import { join } from 'node:path'
import { homedir } from 'node:os'
import { ACTIVE_SKILL_FAMILIES, isSkillFamily, type SkillFamily } from './shared-skill-families.js'

export const FAMILY_SKILL_DIRS: Record<SkillFamily, string> = {
  codex: join(homedir(), '.codex', 'skills'),
  claude: join(homedir(), '.claude', 'skills'),
  antigravity: join(homedir(), '.gemini', 'antigravity', 'skills')
}

export { ACTIVE_SKILL_FAMILIES, isSkillFamily, type SkillFamily }
