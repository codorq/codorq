import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readPrivateIdentifierPatterns } from '../scripts/lib/release-manifest.mjs'

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const guide = read('docs/user/TOOLS_REFERENCE.md')
const section = guide.slice(guide.indexOf('### Recovery CLI discovery and ancestry refusals'), guide.indexOf('Clients without a `SessionStart` hook'))

test('recovery distinguishes runtime CLI selection from identity failure', () => {
  assert.match(section, /project checkout and the serving Codorq installation can be different/)
  assert.match(section, /Corroborate it with the serving runtime/)
  assert.match(section, /HTTP MCP URL identifies an endpoint, not its filesystem root/)
  assert.match(section, /identity-proof-mint --help/)
  for (const option of ['--workspace', '--agent-id', '--tmux-pane', '--session']) {
    assert.ok(section.includes(option), option)
  }
  assert.doesNotMatch(section, /(?:\/Users\/|\/home\/)[^/\s]+\//)
  for (const pattern of readPrivateIdentifierPatterns()) assert.doesNotMatch(section, pattern)
})

test('ancestry refusals permit only approved same-own-pane retry and preserve proof sequencing', () => {
  assert.match(section, /`caller_not_in_pane` fails closed/)
  assert.match(section, /permission-denied `ps` result is missing evidence/)
  assert.match(section, /narrowly scoped escalation for that exact mint command/)
  assert.match(section, /If approved, retry once/)
  assert.match(section, /ancestry still mismatches[\s\S]*stop and report sanitized evidence/)
  assert.match(section, /Never spoof environment\/PIDs/)
  assert.match(section, /relax identity guards, or register a duplicate/)
  assert.match(section, /`identity_adopt` on[\s\S]*your own MCP transport, then `workspace_my_work`/)
  assert.match(section, /checkpoint reference/)
  assert.match(section, /mint success alone does not bind/)
})

test('shipped skills and workflow docs route to one bounded recovery guide and explicit refresh', () => {
  for (const name of ['codorq', 'codorq-codex', 'codorq-claude', 'codorq-antigravity', 'codorq-mcp']) {
    assert.match(read(`templates/skills/${name}/SKILL.md`), /RECIPIENT_GUIDE\.md/, name)
  }
  const recipientGuide = read('templates/skills/codorq/RECIPIENT_GUIDE.md')
  assert.match(recipientGuide, /serving Codorq CLI/)
  assert.match(recipientGuide, /trusted in-pane `identity-proof-mint` for the exact runtime session/)
  assert.match(recipientGuide, /single-use proof with `identity_adopt`/)
  assert.match(recipientGuide, /readable ancestry mismatch or a refused recovery is a\s+stop and report condition/)
  assert.match(recipientGuide, /do not retry with a different pane, register a duplicate/)
  for (const path of [
    'README.md', 'docs/user/GETTING_STARTED.md', 'docs/user/CONFIGURATION.md',
    'docs/user/TMUX_OPERATOR_CHEATSHEET.md', 'docs/agents/AGENT_GUIDELINES.md',
    'docs/agents/ROLE_GUIDES.md', 'docs/agents/MULTI_AGENT_PLAN_EXECUTION.md'
  ]) {
    assert.match(read(path), /TOOLS_REFERENCE.md#recovery-cli-discovery-and-ancestry-refusals/, path)
  }
  assert.match(section, /skills-sync[\s\S]*--root "\$codorq_recovery_root" --agents codex,claude,antigravity --dry-run/)
  assert.match(section, /sync overwrites installed[\s\S]*copies without a backup/)
  assert.match(section, /Sync does not reload guidance already[\s\S]*held by a live conversation/)
  // Verify the documented source-root semantics and options against the actual CLI implementation.
  const cli = read('src/index.ts')
  assert.match(cli, /\.command\('skills-sync'\)/)
  assert.match(cli, /\.option\('--root <path>'/)
  assert.match(cli, /\.option\('--dry-run'/)
  assert.match(cli, /existsSync\(join\(rootDir, 'skills'\)\)/)
  assert.match(cli, /join\(rootDir, 'templates', 'skills'\)/)
})


test('Antigravity refusal guidance retains stop-and-report routing within the skill budget', () => {
  const skill = read('templates/skills/codorq-antigravity/SKILL.md')
  const binding = skill.slice(skill.indexOf('## Fresh Registration and Terminal Binding'), skill.indexOf('## Pane-Bound Identity First'))
  assert.match(binding, /Never request process\/pane removal; stop and report refusals to the lead/)
})
