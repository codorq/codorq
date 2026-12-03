import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildSkillsToUseSection } from '../src/shared-skills-guidance.js'

const repoRoot = new URL('..', import.meta.url).pathname

function section(content: string, heading: string): string {
  const start = content.indexOf(heading)
  assert.notEqual(start, -1, `missing section: ${heading}`)
  const rest = content.slice(start + heading.length)
  const next = rest.search(/\n#{2,3} /)
  return next === -1 ? rest : rest.slice(0, next)
}

// An instruction to load a skill is only legitimate when it names the condition that makes it a
// first load. Anything else, sitting in a check-in or wake section, reads as "do this every time".
const LOAD_INSTRUCTION = /\b(?:load|re-?read|reload|invoke|combine)\b[^.\n]*\bskill/i
const SKILL_NAME = /`codorq(?:-[a-z-]+)?`/
const FIRST_LOAD_QUALIFIER = /already loaded|not loaded yet|new session|first (?:Codorq )?turn|at most once per session|once per session/i

// The operator observed agents rereading codorq and codorq-lead on every plain `c`, which spends
// the startup budget again and delays dispatch (task 5ed676a4). The guidance the installer writes
// caused it: an unconditional "Combine: <three skills>" list with no live-session exemption.
test('generated family guidance loads skills once per session, not on every c or wake', () => {
  for (const family of ['claude', 'antigravity'] as const) {
    const generated = buildSkillsToUseSection(family)

    assert.match(generated, /at most once per session/, `${family}: must bound loading to the session`)
    assert.match(
      generated,
      /`c` or `codorq-wake:` line in a live session is an execution sweep, not\s+onboarding/,
      `${family}: must distinguish a live-session sweep from onboarding`
    )
    assert.match(generated, /do not re-read them/, `${family}: must forbid the reload`)

    // The exact shape of the defect: a bare imperative list read as a per-check-in instruction.
    assert.doesNotMatch(generated, /^Combine:$/m, `${family}: must not restate the unconditional trio`)

    // The canonical contract is the one skill a routine session needs, and the old section omitted
    // it entirely while mandating the three that defer to it.
    assert.match(generated, /`codorq` — the canonical bootstrap contract/, `${family}: must name the canonical contract`)
  }
})

test('the canonical contract states the live-session rule every family reads', () => {
  // Codex has no generated rules file at all — its Codorq guidance IS the installed skill set — so
  // a rule that lives only in the generated Claude/Antigravity guidance never reaches it. The
  // canonical contract is installed for every family, which makes it the only placement that
  // covers Codex, and finding 65d500b9 required it there after a first attempt left it out.
  const canonical = readFileSync(join(repoRoot, 'templates/skills/codorq/SKILL.md'), 'utf8')

  assert.match(canonical, /Read on demand, at most once per session:/)
  assert.match(canonical, /skills you already hold are not re-read/)
  assert.match(
    canonical,
    /`c` and any `codorq-wake:` line are an execution sweep in a live session/,
    'the check-in section must name the wake prompt, not only the operator keyword'
  )
  assert.match(canonical, /not a status report and\s+not onboarding/)

  // The frontmatter descriptor is what a harness matches when it decides to load a skill, so a
  // descriptor reading "load this once on any Codorq work" invites a load on every wake no matter
  // what the body says. It has to carry the session bound too.
  const frontmatter = canonical.slice(0, canonical.indexOf('---', 4))
  assert.match(frontmatter, /Load once per session, on your first Codorq turn/)
  assert.match(frontmatter, /a later c or codorq-wake sweep must not reload it/)

  // Every family skill must keep the per-session bound, since that is the sentence a family-only
  // reader sees. They must not restate the canonical rule itself — that is what the byte ceilings
  // in tests/startup-skill-budget.test.ts exist to prevent.
  for (const family of ['codorq-codex', 'codorq-claude', 'codorq-antigravity']) {
    const skill = readFileSync(join(repoRoot, `templates/skills/${family}/SKILL.md`), 'utf8')
    assert.match(skill, /once per session/, `${family}: must bound skill loading to the session`)
  }
})

test('new sessions and not-yet-loaded role or family skills stay legitimate loads', () => {
  const guidance = readFileSync(join(repoRoot, 'docs/agents/AGENT_GUIDELINES.md'), 'utf8')
  const checkIn = section(guidance, '### Check-in Shortcut')

  assert.match(checkIn, /first Codorq turn of a session/)
  assert.match(checkIn, /a genuinely new session/)
  assert.match(checkIn, /task-boundary `\/clear`/)
  assert.match(checkIn, /first use of a role, family, or MCP skill this session has not\s+loaded\s+yet/)

  for (const family of ['claude', 'antigravity'] as const) {
    const generated = buildSkillsToUseSection(family)
    assert.match(generated, /Loading is correct in a new session/, `${family}: new-session load must stay documented`)
    assert.match(
      generated,
      /first use of a role, family, or MCP skill this session has not\s+loaded\s+yet/,
      `${family}: first load of an unloaded skill must stay documented`
    )
  }
})

test('every check-in or wake surface that directs a skill load qualifies it as a first load', () => {
  const guidance = readFileSync(join(repoRoot, 'docs/agents/AGENT_GUIDELINES.md'), 'utf8')
  const canonical = readFileSync(join(repoRoot, 'templates/skills/codorq/SKILL.md'), 'utf8')

  const surfaces: Record<string, string> = {
    'AGENT_GUIDELINES.md § Check-in Shortcut': section(guidance, '### Check-in Shortcut'),
    'AGENT_GUIDELINES.md § Mandatory Check-in Decision Rule': section(guidance, '### Mandatory Check-in Decision Rule'),
    'codorq/SKILL.md § Check-in': section(canonical, '## Check-in (`c`)'),
    'codorq/SKILL.md preamble': canonical.slice(0, canonical.indexOf('## Runtime Model')),
    'codorq-codex/SKILL.md § Skill Loading': readFileSync(join(repoRoot, 'templates/skills/codorq-codex/SKILL.md'), 'utf8'),
    'codorq-claude/SKILL.md § Skill Loading': readFileSync(join(repoRoot, 'templates/skills/codorq-claude/SKILL.md'), 'utf8'),
    'codorq-antigravity/SKILL.md § Skill Loading': readFileSync(join(repoRoot, 'templates/skills/codorq-antigravity/SKILL.md'), 'utf8'),
    'generated claude guidance': buildSkillsToUseSection('claude'),
    'generated antigravity guidance': buildSkillsToUseSection('antigravity')
  }

  const offenders: string[] = []
  for (const [name, body] of Object.entries(surfaces)) {
    // Two shapes count as directing a load: a sentence that says so, and a bare imperative heading
    // over a list of skill names — the shape the generated guidance actually used.
    const directsLoad =
      LOAD_INSTRUCTION.test(body) || (/^(?:Combine|Load|Read|Use|Invoke):?\s*$/m.test(body) && SKILL_NAME.test(body))
    if (!directsLoad) continue
    if (FIRST_LOAD_QUALIFIER.test(body)) continue
    offenders.push(name)
  }
  assert.deepEqual(
    offenders,
    [],
    'a check-in/wake surface may direct a skill load only where it says which first load it means'
  )
})
