import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { extractCanonicalSectionClauses } from '../src/core/canonical-reporting-contract.js'
import { ACTIVE_SKILL_FAMILIES } from '../src/shared-skill-families.js'

const SKILLS_DIR = join(process.cwd(), 'templates', 'skills')
const CANONICAL = join(SKILLS_DIR, 'codorq', 'SKILL.md')
const GUIDELINES = join(process.cwd(), 'docs', 'agents', 'AGENT_GUIDELINES.md')

const familySkill = (family: string) => readFileSync(join(SKILLS_DIR, `codorq-${family}`, 'SKILL.md'), 'utf8')

// The canonical Safety section is the only copy of this rule that reaches every family: skill
// families install it as a file, and families with no skills directory (opencode) receive the
// same section's bullets through the MCP agent brief. Asserting it here is what makes the
// per-family sections below additive mechanism rather than four independent restatements.
test('the canonical Safety section owns the drain rule that reaches every family', () => {
  const clauses = extractCanonicalSectionClauses(readFileSync(CANONICAL, 'utf8'), '## Safety')
  const drain = clauses.find((clause) => /\bDrain (?:what you background|background processes)\b/.test(clause))
  assert.ok(drain, 'the canonical Safety section must carry the drain-what-you-background clause')
  assert.match(drain, /\bBefore (?:any )?handoff, pause, compaction, or exit\b/)
  assert.match(drain, /\bexact pid\b/)
  assert.match(drain, /\bnever by (?:process\s+)?name\b/)
  assert.match(drain, /verify they are gone/)
  assert.match(drain, /Shared services stay up/)
})

// A rule an agent cannot act on is not guidance. Each family gets the mechanism for listing and
// stopping its own background jobs, because "drain them" means a different command per harness.
test('every skill family carries its own background-job mechanism', () => {
  for (const family of ACTIVE_SKILL_FAMILIES) {
    const skill = familySkill(family)
    assert.match(skill, /##\s+Owned Background Jobs/, `codorq-${family} must have an Owned Background Jobs section`)
    assert.match(
      skill,
      /\bbefore handoff, pause, compaction, or exit\b/,
      `codorq-${family} must name the four drain moments`
    )
  }

  // The mechanism is family-specific on purpose: Claude has a job list, the other two do not, so
  // an agent that only reads its own skill still knows how to find what it started.
  assert.match(familySkill('claude'), /\/bashes\b/)
  assert.match(familySkill('claude'), /\bKillShell\b/)
  assert.match(familySkill('codex'), /\bpid you recorded\b/)
  assert.match(familySkill('antigravity'), /\brecord the pid\b/)
})

test('the guidelines distinguish disposable jobs from handed-off services and forbid name kills', () => {
  const guidelines = readFileSync(GUIDELINES, 'utf8')
  assert.match(guidelines, /##\s+Owned Background Process Cleanup/)
  // AC2: a long-running service the workspace keeps must not be drained like a test run.
  assert.match(guidelines, /\bDisposable versus handed off\b/)
  assert.match(guidelines, /\bnpm run up\b/)
  // AC3: exact pid or process-group cleanup, never a broad process-name kill.
  assert.match(guidelines, /kill -- -<pgid>/)
  assert.match(guidelines, /ps -o pid,command -p <pid>/)
  assert.match(guidelines, /\bpkill -f node\b/)
  assert.match(guidelines, /\bkillall node\b/)

  // The two lifecycle checklists an agent actually follows must both point at the rule, or it is
  // a section nobody reaches at the moment it matters.
  assert.match(guidelines, /Drain owned background jobs[\s\S]{0,400}?Owned Background Process Cleanup/)
})
