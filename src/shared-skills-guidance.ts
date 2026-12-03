import type { SkillFamily } from './shared-skill-families.js'

const FAMILY_SKILL: Record<SkillFamily, string> = {
  codex: 'codorq-codex',
  claude: 'codorq-claude',
  antigravity: 'codorq-antigravity'
}

/**
 * The "Skills To Use" section of the generated family guidance.
 *
 * Shared because the rule it states is the same for every family and was previously duplicated per
 * builder: a live already-onboarded session must not re-read a skill body it already holds. An
 * unconditional "combine these skills" list here is read as a per-check-in instruction, which is
 * what made agents reload the canonical and role skills on every `c` and `codorq-wake:` sweep.
 */
export function buildSkillsToUseSection(family: SkillFamily): string {
  return `## Skills To Use

Load each of these at most once per session, then keep what you loaded:
- \`codorq\` — the canonical bootstrap contract; load it first, on your first Codorq turn
- one role skill matching your active role:
  - \`codorq-lead\` only when you are explicitly acting as lead
  - \`codorq-worker\` for \`dev\` / \`maintenance_dev\` / \`docs_dev\` / \`backend_dev\` / \`frontend_dev\`
  - \`codorq-reviewer\` for \`reviewer\`
  - \`codorq-qa\` for \`qa\`
- on demand only: \`${FAMILY_SKILL[family]}\` for this family's specifics, \`codorq-mcp\` for the full
  MCP surface and session recovery

A \`c\` or \`codorq-wake:\` line in a live session is an execution sweep, not onboarding: the skills
this session already loaded stay loaded, so do not re-read them — run \`workspace_my_work\` and act
on what it returns. Loading is correct in a new session (including the session a task-boundary
\`/clear\` starts), and on the first use of a role, family, or MCP skill this session has not loaded
yet — a role you were just given, or a \`codorq-mcp\` recovery path you have not read.

For plain \`c\` check-ins on non-lead sessions, do NOT load \`codorq-lead\`.`
}
