import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const repoRoot = new URL('..', import.meta.url).pathname
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8')

// The prohibition binds every non-lead role identically, so the canonical contract states it once
// and each role skill inherits it as a declared prerequisite. The stale-pane caveat is stated in the
// family-agnostic form: a different family holding lead after a restart is the valid lead.
test('Non-lead role guidance forbids clearing/claiming the lead lock on stale broken-pane assumptions', () => {
  const canonical = read('templates/skills/codorq/SKILL.md')
  assert.match(
    canonical,
    /Never call `workspace_clear_lead` or `workspace_claim_lead` unless you hold the lead role/,
    'canonical: non-lead lead-lock prohibition'
  )
  assert.match(
    canonical,
    /holding lead after a restart is the valid lead, not a stale pane/,
    'canonical: stale-pane assumption is not grounds for a takeover'
  )
  for (const rel of [
    'templates/skills/codorq-worker/SKILL.md',
    'templates/skills/codorq-reviewer/SKILL.md',
    'templates/skills/codorq-qa/SKILL.md'
  ]) {
    assert.match(read(rel), /canonical bootstrap contract/, `${rel} must declare the canonical contract`)
  }
})

test('Lead takeover/clear flow requires a fresh lead-transition check plus operator authorization', () => {
  const content = read('templates/skills/codorq-lead/SKILL.md')
  assert.match(
    content,
    /requires a fresh `workspace_lead_transitions` check plus explicit operator authorization/
  )
})

// Stated once, and family-agnostic: the rule was never about Codex specifically, so the surface and
// family skills defer to the canonical rather than each naming one family's historical incident.
test('Check-in guidance distinguishes a current lead of another family from a stale pane', () => {
  assert.match(
    read('templates/skills/codorq/SKILL.md'),
    /A different family holding lead after a restart is the valid lead, not a stale pane/
  )
  for (const rel of ['templates/skills/codorq-mcp/SKILL.md', 'templates/skills/codorq-claude/SKILL.md']) {
    assert.match(read(rel), /canonical bootstrap contract/, `${rel} must declare the canonical contract`)
  }
})
