import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { forbiddenContentPatterns, readPrivateIdentifierPatterns } from '../scripts/lib/release-manifest.mjs'
import { fixtureHome } from './support/fixture-home.js'

function inventory(content: string, dir = mkdtempSync(join(tmpdir(), 'codorq-private-ids-'))): string {
  const file = join(dir, 'terms.txt')
  writeFileSync(file, content)
  return file
}

test('private identifiers are read from an external inventory as literal case-insensitive terms', () => {
  const patterns = readPrivateIdentifierPatterns(inventory('example-operator\n\n  corp.example  \n'))
  assert.equal(patterns.length, 2)
  const matches = (sample: string) => patterns.some((pattern) => pattern.test(sample))
  assert.ok(matches('contact: EXAMPLE-OPERATOR@mail.invalid'), 'a synthetic login is caught')
  assert.ok(matches('Copyright corp.example'), 'a synthetic company domain is caught')
  assert.ok(!matches('corpXexample'), 'a dot in a term is literal')
  assert.ok(!matches('An ordinary release note about pane titles.'), 'ordinary text passes')
})

test('without an inventory path no private identifiers apply, but the generic home-path rule still does', () => {
  assert.deepEqual(readPrivateIdentifierPatterns(''), [])
  const generic = forbiddenContentPatterns as RegExp[]
  assert.ok(generic.some((pattern) => pattern.test(`${fixtureHome('mac', 'someone')}/.codorq/memory.db`)))
  assert.ok(!generic.some((pattern) => pattern.test('~/.codorq/memory.db')))
})

function packageRelease(env: Record<string, string | undefined>) {
  return spawnSync(process.execPath, ['scripts/package-release.mjs', '--skip-build'], {
    encoding: 'utf8',
    env: { ...process.env, CODORQ_RELEASE_BASELINE_ARCHIVE: '', CODORQ_PRIVATE_IDENTIFIERS_FILE: undefined, ...env }
  })
}

test('release packaging refuses a missing, empty or in-checkout identifier inventory before staging', () => {
  const missing = packageRelease({})
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /requires CODORQ_PRIVATE_IDENTIFIERS_FILE/)

  const empty = packageRelease({ CODORQ_PRIVATE_IDENTIFIERS_FILE: inventory('\n  \n') })
  assert.notEqual(empty.status, 0)
  assert.match(empty.stderr, /CODORQ_PRIVATE_IDENTIFIERS_FILE is empty/)

  const inside = packageRelease({ CODORQ_PRIVATE_IDENTIFIERS_FILE: 'package.json' })
  assert.notEqual(inside.status, 0)
  assert.match(inside.stderr, /must point outside the repository checkout/)
})
