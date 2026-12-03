import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const repoRoot = new URL('..', import.meta.url).pathname
const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8')

const DATE_HEADING = /^## \d{4}-\d{2}-\d{2}$/
const RELEASE_HEADING = /^## \[\d+\.\d+\.\d+\] - \d{4}-\d{2}-\d{2}$/

test('CHANGELOG.md leads with a dated section heading, not undated bullets', () => {
  const firstHeading = changelog.split('\n').find((line) => line.startsWith('## '))
  assert.ok(firstHeading, 'CHANGELOG.md has no "## " section heading at all')
  assert.ok(
    DATE_HEADING.test(firstHeading) || RELEASE_HEADING.test(firstHeading),
    `The first "## " heading in CHANGELOG.md must be a "## YYYY-MM-DD" date heading ` +
      `(or a "## [x.y.z] - YYYY-MM-DD" release heading), but found: ${JSON.stringify(firstHeading)}. ` +
      `Add new entries as bullets under today's "## YYYY-MM-DD" heading at the top of the file — ` +
      `do not prepend undated bullets. See docs/agents/AGENT_GUIDELINES.md § Changelog Discipline.`
  )
})
