import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { approxTokensFromBytes } from '../src/core/startup-context-profile.js'

const SKILLS_DIR = join(process.cwd(), 'templates', 'skills')
const CANONICAL = join(SKILLS_DIR, 'codorq', 'SKILL.md')

// The canonical contract is the only Codorq guidance a routine session loads, so its size is the
// startup budget. This ceiling is what keeps that win from being eroded one paragraph at a time.
// This absolute limit is the OPERATIVE guard on canonical growth; the ratio assertion below is a
// frozen historical claim and is deliberately not the binding constraint.
// Raised once, from 9000 B, to seat one rule the file did not previously state: a live session's
// `c` / `codorq-wake:` sweep must not re-read skills it already loaded (task 5ed676a4, required in
// this file by review finding 65d500b9 after a first attempt placed the rule only in the unbudgeted
// surfaces). The increase is the cost of the rule and nothing else: the same change removed a
// duplicated "read on demand" clause from the preamble, and the ceiling still leaves under 60 B of
// slack, so the next paragraph added here fails exactly as before. Trim rather than raise again.
const CANONICAL_BUDGET_BYTES = 9200

// The mandated trio as it stood BEFORE the canonical contract existed, measured once at the
// c9855572 dedupe and deliberately frozen here.
//
// It must never be re-read from the live files. Those three skills are still being slimmed, and
// while this was computed from them, every byte trimmed from any of them tightened the ceiling on
// the canonical file, which had not changed — so the guard punished exactly the cleanup it was
// meant to reward, and sat 4 B from firing (finding 152eb8a9, task 635baa0b). Trimming 1,500 B
// from codorq-mcp alone moved the permitted canonical size from 8,208 B to 7,758 B and failed the
// build with a message about the canonical file's percentage.
//
// Frozen, the comparison keeps the meaning it was written for — "cheaper than the guidance it
// replaced" — instead of drifting into "cheaper than whatever those files happen to be today".
const PRE_DEDUPE_TRIO_BYTES = 23_152 + 14_500 + 19_649 // codorq-mcp + codorq-claude + codorq-worker

// A prerequisite banner alone is not a dedupe: the canonical contract only pays for itself once the
// duplicated rules are actually gone from the skills that defer to it. These ceilings are the
// measured post-dedupe sizes plus ~15% headroom, so restoring a removed section fails the suite.
const SKILL_CEILINGS_BYTES: Record<string, number> = {
  'codorq-antigravity': 6500,
  'codorq-claude': 6600,
  'codorq-codex': 6100,
  'codorq-lead': 23000,
  'codorq-mcp': 12500,
  'codorq-pr-review': 7500,
  'codorq-qa': 5400,
  'codorq-reviewer': 5900,
  'codorq-worker': 9800
}

// Sentences the canonical contract owns outright. Any recurrence in a role or family skill means
// the duplication came back, which is exactly the regression the banner cannot detect.
const CANONICAL_ONLY_PHRASES = [
  'Free-form chat is never authorization',
  'mutate the shared runtime database',
  'guessed SQL',
  'operator talks to the lead',
  'does not mean merged',
  'unverified',
  'not a visible write',
  // Mid-sentence and lowercase on purpose: the list is matched case-sensitively, so a phrase taken
  // from the start of a sentence cannot catch the restatement it is meant to catch.
  'unpersisted reasoning cannot be recovered'
]

function skillDirs(): string[] {
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('codorq-'))
    .map((entry) => entry.name)
}

test('the canonical bootstrap contract exists and stays within the startup budget', () => {
  assert.ok(existsSync(CANONICAL), 'templates/skills/codorq/SKILL.md must exist')
  const bytes = readFileSync(CANONICAL).length
  assert.ok(
    bytes <= CANONICAL_BUDGET_BYTES,
    `templates/skills/codorq/SKILL.md is ${bytes} B, over the ${CANONICAL_BUDGET_BYTES} B startup ` +
      `budget (~${approxTokensFromBytes(CANONICAL_BUDGET_BYTES)} tokens) by ${bytes - CANONICAL_BUDGET_BYTES} B. ` +
      `Every session loads this file, so trim it here rather than raising the budget.`
  )
})

test('the canonical contract covers every topic the role and family skills defer to it', () => {
  const content = readFileSync(CANONICAL, 'utf8')
  for (const heading of [
    '## Runtime Model',
    '## Identity',
    '## Check-in',
    '## Status Discipline',
    '## Completion',
    '## Metadata Contract',
    '## Durable Writeback',
    '## Compaction',
    '## Reporting',
    '## Escalation',
    '## Safety'
  ]) {
    assert.ok(content.includes(heading), `canonical contract must state ${heading} once`)
  }
})

test('the canonical contract is materially smaller than the bodies it replaced at startup', () => {
  const canonicalBytes = readFileSync(CANONICAL).length
  const ceiling = Math.floor(PRE_DEDUPE_TRIO_BYTES * 0.3)
  const reduction = 1 - canonicalBytes / PRE_DEDUPE_TRIO_BYTES
  assert.ok(
    reduction >= 0.7,
    `templates/skills/codorq/SKILL.md is ${canonicalBytes} B; it must stay at or under ${ceiling} B ` +
      `(70% smaller than the ${PRE_DEDUPE_TRIO_BYTES} B pre-dedupe trio) — it is over by ` +
      `${canonicalBytes - ceiling} B. This baseline is frozen, so only the canonical file itself ` +
      `can move this number; editing codorq-mcp/claude/worker cannot.`
  )
})

test('every shipped role and family skill defers to the canonical contract', () => {
  const missing = skillDirs().filter(
    (name) => !readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8').includes('canonical bootstrap contract')
  )
  assert.deepEqual(missing, [], 'each codorq-* skill must declare the canonical contract as its prerequisite')
})

// A skill that ships in templates/ but is absent from the installer's allowlist is never written
// to ~/.claude/skills, so the canonical contract would silently not exist for any live agent.
test('the canonical contract is in the shared install set and protected from UI deletion', () => {
  const manifest = readFileSync(join(process.cwd(), 'src', 'shared-skill-manifest.ts'), 'utf8')
  const sharedList = manifest.match(/export const SHARED_SKILL_NAMES = \[([^\]]*)\] as const/)
  assert.ok(sharedList, 'the shared manifest must declare the shared skill install set')
  assert.match(
    sharedList[1],
    /'codorq'/,
    'SHARED_SKILL_NAMES must install the canonical codorq skill for every family'
  )
  const cli = readFileSync(join(process.cwd(), 'src', 'index.ts'), 'utf8')
  assert.match(cli, /import \{[^}]*\bSHARED_SKILL_NAMES\b[^}]*\} from '\.\/shared-skill-manifest\.js'/)
  assert.match(cli, /const wanted = uniqueSkillNames\(\[\.\.\.SHARED_SKILL_NAMES, \.\.\.FAMILY_SKILL_NAMES\[family\]\]\)/)
  assert.match(cli, /syncSkillSet\(skillsRoot, targetDir, wanted, opts\)/)
  const setup = readFileSync(join(process.cwd(), 'src', 'setup', 'clients.ts'), 'utf8')
  assert.match(setup, /import \{[^}]*\bSHARED_SKILL_NAMES\b[^}]*\} from '\.\.\/shared-skill-manifest\.js'/)
  assert.match(setup, /for \(const name of \[\.\.\.SHARED_SKILL_NAMES, \.\.\.FAMILY_SKILL_NAMES\[family\]\]\)/)
  const web = readFileSync(join(process.cwd(), 'src', 'web', 'server.ts'), 'utf8')
  assert.match(web, /const protectedSkills = \[[^\]]*'codorq'/, 'the canonical skill must be delete-protected')
})

test('every deferring skill actually shed the duplicated bodies', () => {
  const over: string[] = []
  for (const name of skillDirs()) {
    const ceiling = SKILL_CEILINGS_BYTES[name]
    assert.ok(ceiling, `${name} has no byte ceiling; add one so its size stays measured`)
    const bytes = readFileSync(join(SKILLS_DIR, name, 'SKILL.md')).length
    if (bytes > ceiling) over.push(`${name}: ${bytes} B > ${ceiling} B`)
  }
  assert.deepEqual(over, [], 'a skill that defers to the canonical contract must not grow back into it')
})

test('no role or family skill restates a rule the canonical contract owns', () => {
  const restated: string[] = []
  for (const name of skillDirs()) {
    const content = readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8')
    for (const phrase of CANONICAL_ONLY_PHRASES) {
      if (content.includes(phrase)) restated.push(`${name}: "${phrase}"`)
    }
  }
  assert.deepEqual(restated, [], 'canonical-only rules must be stated once, in templates/skills/codorq')
})

test('the aggregate shipped guidance stays well below the pre-dedupe footprint', () => {
  // Measured sum of the nine codorq-* skills before the canonical contract existed.
  const PRE_DEDUPE_BYTES = 150_352
  const shipped = skillDirs().reduce(
    (sum, name) => sum + readFileSync(join(SKILLS_DIR, name, 'SKILL.md')).length,
    readFileSync(CANONICAL).length
  )
  const reduction = 1 - shipped / PRE_DEDUPE_BYTES
  assert.ok(
    reduction >= 0.4,
    `shipped Codorq guidance must stay at least 40% below ${PRE_DEDUPE_BYTES} B, got ${shipped} B (${(
      reduction * 100
    ).toFixed(1)}% smaller)`
  )
})

// The startup baseline, not the shipped total, is what AC4 is measured against: a session reads the
// canonical contract plus at most one role skill, where it previously loaded a mandated
// mcp + family + role trio.
test('what a session actually loads at startup is at least halved', () => {
  const previousStartupLoad = PRE_DEDUPE_TRIO_BYTES
  const worstCaseRole = Math.max(
    ...skillDirs()
      .filter((name) => name !== 'codorq-lead')
      .map((name) => readFileSync(join(SKILLS_DIR, name, 'SKILL.md')).length)
  )
  const currentStartupLoad = readFileSync(CANONICAL).length + worstCaseRole
  const reduction = 1 - currentStartupLoad / previousStartupLoad
  assert.ok(
    reduction >= 0.5,
    `canonical + one role skill must be at least 50% below the old mandated trio (${previousStartupLoad} B), got ${currentStartupLoad} B (${(
      reduction * 100
    ).toFixed(1)}% smaller)`
  )
})

// Finding 1d3cf26d: the dedupe is only a saving if the documented composition is the one it was
// measured against. While AGENT_GUIDELINES still mandated the mcp + family + role trio, an agent
// following the project's own docs loaded three skills that no longer carry the shared rules and
// never loaded the contract that does — including the non-lead lead-lock prohibition.
test('the documented skill composition loads the canonical contract, not the old trio', () => {
  const guidelines = readFileSync(join(process.cwd(), 'docs', 'agents', 'AGENT_GUIDELINES.md'), 'utf8')
  const start = guidelines.indexOf('## Recommended Skill Composition')
  assert.ok(start >= 0, 'AGENT_GUIDELINES must document a skill composition')
  const section = guidelines.slice(start, guidelines.indexOf('\n## ', start + 1))

  const canonicalAt = section.indexOf('`codorq`')
  assert.ok(canonicalAt >= 0, 'the composition must name the canonical `codorq` skill')
  for (const deferred of ['`codorq-mcp`', '`codorq-claude`']) {
    const at = section.indexOf(deferred)
    if (at < 0) continue
    assert.ok(
      canonicalAt < at,
      `the canonical contract must be listed before ${deferred}, or an agent following the docs never loads it`
    )
  }
  assert.match(
    section,
    /on demand/i,
    'the family and MCP skills must be documented as on-demand reads, not startup loads'
  )
})

test('the canonical contract does not point agents at a per-role skill for the shared rules', () => {
  const content = readFileSync(CANONICAL, 'utf8')
  assert.match(content, /Read on demand, (?:not at startup|at most once per session)/, 'the on-demand rule must be explicit')
  assert.ok(
    !/load .*codorq-mcp.* (and|plus) .*codorq-claude/i.test(content),
    'the canonical contract must not re-mandate loading the old skill trio at startup'
  )
})
