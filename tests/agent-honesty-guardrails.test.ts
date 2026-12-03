import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname

function read(rel: string) {
  return readFileSync(join(root, rel), 'utf-8')
}

test('AGENT_GUIDELINES documents verified-claims honesty rules', () => {
  const doc = read('docs/agents/AGENT_GUIDELINES.md')
  assert.match(doc, /Verified Claims/, 'section heading present')
  assert.match(doc, /verify.*before.*claiming|[Bb]efore.*claim.*verify|verify it/i, 'verify-before-claim rule')
  assert.match(doc, /unverified/i, 'label-unverified guidance')
  assert.match(doc, /actual.*execution|ran the command/i, 'test-success requires actual execution')
  assert.match(doc, /[Dd]ependency gate|ask before adding/i, 'dependency gate')
  assert.match(doc, /[Ee]vidence format|evidence.*handoff/i, 'evidence format for handoffs')
  assert.match(doc, /verification layer|verify.*layer/i, 'verification layer explanation')
})

// The rule applies to every role and family, so it is stated once in the canonical contract that
// they all declare as their prerequisite. Asserting it in each skill body would demand back the
// duplication the canonical contract exists to remove.
test('the canonical contract carries the verified-claims rules for every skill that defers to it', () => {
  const canonical = read('templates/skills/codorq/SKILL.md')
  assert.match(canonical, /[Vv]erified [Cc]laims/, 'canonical: Verified Claims section')
  assert.match(canonical, /unverified/i, 'canonical: unverified-label rule')
  assert.match(canonical, /read the\s+file or search for it|verify.*before.*claim/i, 'canonical: verify-before-claim')
  assert.match(canonical, /dependency/i, 'canonical: dependency gate')
  assert.match(canonical, /ran them this session/i, 'canonical: test-success requires actual execution')

  for (const name of ['codorq-worker', 'codorq-codex', 'codorq-antigravity', 'codorq-claude']) {
    assert.match(
      read(`templates/skills/${name}/SKILL.md`),
      /canonical bootstrap contract/,
      `${name}: must declare the canonical contract as its prerequisite`
    )
  }
})
