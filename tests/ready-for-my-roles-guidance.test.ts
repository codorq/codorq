import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Task 28f6d252: families disagreed on whether readyForMyRoles is actionable, and the rebind prompt
// told agents to "stay in presence mode". The canonical rule lives in the `codorq` skill's Check-in
// section; every family skill carries one identical sentence that defers to it.

const repoRoot = new URL('..', import.meta.url).pathname
const skillsDir = join(repoRoot, 'templates/skills')
const read = (path: string) => readFileSync(join(repoRoot, path), 'utf8')
// The worked example quotes the old wording on purpose; every other line is held to the rule.
const withoutWorkedExample = (text: string) => text.split('\n').filter((line) => !line.startsWith('**Worked example')).join('\n')

// Every skill directory that is not a role, protocol, or canonical skill is a family identity
// skill. Enumerating the directory rather than listing families is what covers a new family on the
// day it ships, which is how this drift first arrived.
const NON_FAMILY_SKILLS = new Set([
  'codorq',
  'codorq-mcp',
  'codorq-lead',
  'codorq-qa',
  'codorq-reviewer',
  'codorq-worker',
  'codorq-pr-review',
  'multi-agent-plan-execution'
])
const familySkills = readdirSync(skillsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !NON_FAMILY_SKILLS.has(entry.name))
  .map((entry) => entry.name)

const SHARED_PRESENCE_LINE =
  '- **Presence Mode (default):** stay registered and terminal-bound while idle. Claim `readyForMyRoles` work per the `codorq` Check-in rule.'
const WITHHOLDING = /self-claim\s+unassigned|do\s+not\s+(?:autonomously\s+)?claim\s+(?:or\s+execute\s+)?(?:unassigned\s+)?tasks|self-claim\b[^\n]*(?:without|unless)[^\n]*(?:routing|assign)/i

test('the canonical Check-in rule makes role-visible ready work claimable without assignment', () => {
  const canonical = read('templates/skills/codorq/SKILL.md')
  assert.match(canonical, /`readyForMyRoles`\s+has\s+a\s+claimable\s+`ready`\s+task\s+for\s+your\s+role\s+→\s+claim\s+and\s+start\s+it\./)
  assert.match(canonical, /A\s+missing\s+`assignedAgentId`\s+is\s+not\s+a\s+blocker;\s+role\s+routing\s+is\s+authorization\./)
})

test('every family skill, including any added later, carries the one shared Presence line', () => {
  assert.ok(familySkills.includes('codorq-claude') && familySkills.includes('codorq-codex') && familySkills.includes('codorq-antigravity'),
    `family enumeration looks wrong: ${familySkills.join(', ')}`)
  for (const skill of familySkills) {
    const text = read(`templates/skills/${skill}/SKILL.md`)
    assert.ok(text.includes(SHARED_PRESENCE_LINE), `${skill} must carry the shared Presence line verbatim`)
    assert.doesNotMatch(text, WITHHOLDING, `${skill} must not tell agents to withhold claimable work`)
  }
})

test('the long-form guidance agrees, and explains why registering and claiming differ', () => {
  // src/index.ts writes the Claude and Antigravity guidance blocks into initialised repositories.
  for (const path of ['docs/agents/AGENT_GUIDELINES.md', 'docs/agents/FAMILY_GUIDELINES.md', 'docs/agents/ROLE_GUIDES.md', 'src/index.ts']) {
    assert.doesNotMatch(withoutWorkedExample(read(path)), WITHHOLDING, `${path} must not tell agents to withhold claimable work`)
  }
  assert.doesNotMatch(read('src/index.ts'), /Opt-in\s+only\s+when\s+a\s+task\s+is\s+assigned\s+to\s+you/)
  assert.doesNotMatch(read('docs/agents/AGENT_GUIDELINES.md'), /\*\*Opt-in\s+only\s+when:\*\*/)
  const guidelines = read('docs/agents/AGENT_GUIDELINES.md')
  assert.match(guidelines, /Presence\s+is\s+a\s+registration\s+and\s+binding\s+state,\s+not\s+a\s+reason\s+to\s+withhold\s+work/)
  assert.match(guidelines, /\*\*Why\s+these\s+are\s+two\s+different\s+instructions\.\*\*[^\n]*keeps\s+its\s+identity,\s+roles\s+and\s+terminal\s+binding[^\n]*silently\s+strands\s+role-routed\s+work/)
  assert.match(guidelines, /\*\*Worked\s+example\s+\(2026-08-16\)\.\*\*[^\n]*four\s+P0\s+tasks\s+in\s+`readyForMyRoles`[^\n]*did\s+nothing/)
})

// Two rebind prompt variants ship: the legacy one, and the safer one that recovers identity through
// the family skill instead of registering. Each must still end in claiming role-visible work.
const REBIND_PROMPTS = {
  legacy: { marker: 'Re-register/rebind this Codorq session now', claims: /Stay registered when idle, and claim readyForMyRoles work\./ },
  safe: {
    marker: "Use your Codorq family skill to verify the current workspace and recover this pane's identity.",
    claims: /After successful binding, run workspace_my_work and claim eligible readyForMyRoles work\./
  }
} as const
const REQUIRED_REBIND_PROMPTS: Array<[path: string, kind: keyof typeof REBIND_PROMPTS, count: number]> = [
  ['docs/user/GETTING_STARTED.md', 'legacy', 1],
  ['templates/skills/codorq-lead/SKILL.md', 'legacy', 1],
  ['docs/user/TMUX_OPERATOR_CHEATSHEET.md', 'safe', 2]
]

test('no shipped rebind prompt tells an agent to stay in presence mode instead of claiming', () => {
  const files = [
    ...readdirSync(join(repoRoot, 'docs/user')).filter((f) => f.endsWith('.md')).map((f) => `docs/user/${f}`),
    ...readdirSync(join(repoRoot, 'docs/agents')).filter((f) => f.endsWith('.md')).map((f) => `docs/agents/${f}`),
    ...readdirSync(skillsDir).map((d) => `templates/skills/${d}/SKILL.md`)
  ]
  const found = new Map<string, number>()
  for (const path of files) {
    const text = withoutWorkedExample(read(path))
    assert.doesNotMatch(text, /stay\s+registered\s+in\s+presence\s+mode/i, `${path} still carries the execution-suppressing prompt`)
    for (const line of text.split('\n')) {
      for (const [kind, prompt] of Object.entries(REBIND_PROMPTS)) {
        if (!line.includes(prompt.marker)) continue
        found.set(`${path}\0${kind}`, (found.get(`${path}\0${kind}`) ?? 0) + 1)
        assert.match(line, prompt.claims, `${path}: ${kind} rebind prompt must keep work claimable`)
        if (kind === 'safe') {
          assert.match(line, /Report any identity refusal/, `${path}: safe rebind prompt must still report identity refusals`)
          assert.doesNotMatch(line, /agent_register/, `${path}: safe rebind prompt must not fall back to agent_register`)
        }
      }
    }
  }
  for (const [path, kind, count] of REQUIRED_REBIND_PROMPTS) {
    const actual = found.get(`${path}\0${kind}`) ?? 0
    assert.ok(actual >= count, `${path}: expected ${count} ${kind} rebind prompt(s) starting "${REBIND_PROMPTS[kind].marker}", found ${actual}`)
  }
})
