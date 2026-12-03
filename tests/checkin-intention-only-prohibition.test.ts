import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const CANONICAL = join(process.cwd(), 'templates', 'skills', 'codorq', 'SKILL.md')

function canonicalCheckinSection(): string {
  const content = readFileSync(CANONICAL, 'utf8')
  const start = content.indexOf('## Check-in')
  assert.ok(start >= 0, 'canonical contract must have a ## Check-in section')
  const end = content.indexOf('\n## ', start + 1)
  return content.slice(start, end)
}

test('the canonical check-in rule treats claim-then-intention-only as a protocol violation (task b4988584)', () => {
  const section = canonicalCheckinSection()
  assert.match(
    section,
    /I'll proceed/i,
    'check-in section must name the intention-only narration shape it prohibits'
  )
  assert.match(
    section,
    /same violation as not claiming/i,
    'check-in section must state that intention-only completion is equivalent to not claiming the work'
  )
})
