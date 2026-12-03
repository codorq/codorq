import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const CANONICAL = join(process.cwd(), 'templates', 'skills', 'codorq', 'SKILL.md')

function canonicalSafetySection(): string {
  const content = readFileSync(CANONICAL, 'utf8')
  const start = content.indexOf('## Safety')
  assert.ok(start >= 0, 'canonical contract must have a ## Safety section')
  const end = content.indexOf('\n## ', start + 1)
  return content.slice(start, end)
}

test('the canonical Safety rule forbids destructive cleanup of unowned shared-worktree files (task c5122465)', () => {
  const section = canonicalSafetySection()
  assert.match(
    section,
    /unknown untracked files in shared worktrees as destructive to remove/i,
    'Safety section must treat an unknown untracked file as destructive to remove'
  )
  assert.match(
    section,
    /files you did not create without proof or typed operator approval/i,
    'Safety section must require proof of ownership or typed operator approval before removing a file'
  )
  assert.match(
    section,
    /preserve them, report path and ownership evidence, and route to lead/i,
    'Safety section must require preserving and reporting the file rather than silently deleting it'
  )
})
