import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectEnvInventory } from '../scripts/env-inventory.mjs'

const CONFIGURATION = 'docs/user/CONFIGURATION.md'
const NAME = /^`((?:CODORQ_[A-Z0-9_*]+)|[A-Z][A-Z0-9_]{2,})`$/
// Read in source but kept out of recipient-facing docs. The release sanitizer in
// scripts/package-release.mjs (forbiddenStartupPatterns) refuses CODORQ_LOCAL_DEV in any staged
// recipient file, and tests/release-archive-wording.test.ts holds CONFIGURATION.md to that (task 8670060d).
// CODORQ_TEST_PLATFORM only selects a fixture platform when using the injected process probe.
const INTERNAL_UNDOCUMENTED = ['CODORQ_LOCAL_DEV', 'CODORQ_TEST_PLATFORM']

function tierSection(): string {
  const doc = readFileSync(CONFIGURATION, 'utf8')
  const start = doc.indexOf('## Environment variable tiers (1.0)')
  assert.notEqual(start, -1, 'CONFIGURATION.md has the environment variable tiers section')
  const end = doc.indexOf('\n## ', start + 1)
  return doc.slice(start, end === -1 ? undefined : end)
}

function documentedTiers() {
  const tiers: Record<'common' | 'advanced' | 'experimental', string[]> = { common: [], advanced: [], experimental: [] }
  let tier: keyof typeof tiers | null = null
  for (const line of tierSection().split('\n')) {
    const heading = /^### (Common|Advanced|Experimental)$/.exec(line)
    if (heading) {
      tier = heading[1].toLowerCase() as keyof typeof tiers
      continue
    }
    if (!tier) continue
    if (tier === 'common' && line.startsWith('| `')) {
      const name = NAME.exec(line.split('|')[1].trim())
      if (name) tiers.common.push(name[1])
    }
    if (tier !== 'common' && line.startsWith('- **')) {
      for (const token of line.slice(line.indexOf(':**') + 3).split(',')) {
        const name = NAME.exec(token.trim())
        assert.ok(name, `"${token.trim()}" in the ${tier} list is a backticked variable name`)
        tiers[tier].push(name[1])
      }
    }
  }
  return tiers
}

test('internal variables kept out of the docs are still read and are not documented', () => {
  const inventory = [...collectEnvInventory().keys()]
  const doc = readFileSync(CONFIGURATION, 'utf8')
  assert.deepEqual(INTERNAL_UNDOCUMENTED.filter((name) => !inventory.includes(name)), [], 'no longer read in source; drop it from the internal list')
  assert.deepEqual(INTERNAL_UNDOCUMENTED.filter((name) => doc.includes(name)), [], 'must stay out of CONFIGURATION.md')
})

test('the documented environment tiers cover exactly the variables the runtime reads', () => {
  const inventory = [...collectEnvInventory().keys()].filter((name) => !INTERNAL_UNDOCUMENTED.includes(name))
  const tiers = documentedTiers()
  const documented = [...tiers.common, ...tiers.advanced, ...tiers.experimental]
  assert.deepEqual(documented.filter((name, index) => documented.indexOf(name) !== index), [], 'each variable appears in one tier once')
  assert.deepEqual(inventory.filter((name) => !documented.includes(name)), [], 'read in source but missing from CONFIGURATION.md tiers')
  assert.deepEqual(documented.filter((name) => !inventory.includes(name)), [], 'listed in CONFIGURATION.md tiers but not read in source')
})

test('the common set stays small and holds only Codorq variables', () => {
  const { common } = documentedTiers()
  assert.ok(common.length > 0 && common.length <= 25, `common set has ${common.length} variables`)
  assert.deepEqual(common.filter((name) => !name.startsWith('CODORQ_')), [])
})

test('the inventory counts reads with their file anchors and ignores writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-env-inventory-'))
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'scripts', 'hooks'), { recursive: true })
  writeFileSync(join(root, 'src', 'a.ts'), [
    "const dir = process.env.CODORQ_FIXTURE_DIR || '/tmp'",
    "const port = env['CODORQ_FIXTURE_PORT']",
    "childEnv.CODORQ_FIXTURE_WRITTEN = 'x'",
    'delete env.CODORQ_FIXTURE_DELETED',
    "const roles = parseCsvEnv('CODORQ_FIXTURE_ROLES', 'CODORQ_FIXTURE_ROLE')",
    "const KEYS_ENV = ['CODORQ_FIXTURE_KEY']",
    'const model = `CODORQ_${family}_FIXTURE_MODEL`',
    "if (process.env.CODORQ_FIXTURE_DIR === 'x') {}"
  ].join('\n'))
  writeFileSync(join(root, 'src', 'a.test.ts'), 'process.env.CODORQ_FIXTURE_IN_TEST')
  writeFileSync(join(root, 'scripts', 'hooks', 'h.sh'), 'export X="${CODORQ_FIXTURE_SHELL:-1}"\n')

  assert.deepEqual(Object.fromEntries(collectEnvInventory(root)), {
    'CODORQ_*_FIXTURE_MODEL': ['src/a.ts:7'],
    CODORQ_FIXTURE_DIR: ['src/a.ts:1'],
    CODORQ_FIXTURE_KEY: ['src/a.ts:6'],
    CODORQ_FIXTURE_PORT: ['src/a.ts:2'],
    CODORQ_FIXTURE_ROLE: ['src/a.ts:5'],
    CODORQ_FIXTURE_ROLES: ['src/a.ts:5'],
    CODORQ_FIXTURE_SHELL: ['scripts/hooks/h.sh:1']
  })
})
