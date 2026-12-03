import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

test('AC6: release archive passes automated wording/command scan with no sqlite startup path', () => {
  const rootDir = process.cwd()
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'))
  const version = pkg.version || '0.0.0'
  const stagingRoot = join(rootDir, 'release', `codorq-${version}`)

  // 1. Stage the release package via packager with --skip-build
  const syntheticInventory = join(mkdtempSync(join(tmpdir(), 'codorq-release-ids-')), 'terms.txt')
  writeFileSync(syntheticInventory, 'example-operator\ncorp.example\n')
  const packagerRes = spawnSync('node', ['scripts/package-release.mjs', '--skip-build'], {
    cwd: rootDir,
    encoding: 'utf8',
    env: { ...process.env, CODORQ_PRIVATE_IDENTIFIERS_FILE: process.env.CODORQ_PRIVATE_IDENTIFIERS_FILE || syntheticInventory }
  })
  assert.equal(packagerRes.status, 0, `package-release failed: ${packagerRes.stderr || packagerRes.stdout}`)
  assert.ok(existsSync(stagingRoot), 'Staged release root must exist')

  // 2. Scan every text file in stagingRoot
  function walk(dir: string, files: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath, files)
      } else if (entry.isFile()) {
        files.push(fullPath)
      }
    }
    return files
  }

  const stagedFiles = walk(stagingRoot)
  const forbiddenPatterns = [
    /CODORQ_DB_ENGINE=sqlite/,
    /CODORQ_LOCAL_DEV/
  ]

  const violations: string[] = []
  for (const file of stagedFiles) {
    const rel = relative(stagingRoot, file).split('\\').join('/')
    // Skip compiled bundles in dist/ and the packager script itself
    if (rel.startsWith('dist/') || rel === 'scripts/package-release.mjs') {
      continue
    }

    if (rel.endsWith('.md') || rel.endsWith('.txt') || rel.endsWith('.json') || rel.endsWith('.mjs') || rel.endsWith('.sh')) {
      const content = readFileSync(file, 'utf8')
      for (const pattern of forbiddenPatterns) {
        if (pattern.test(content)) {
          violations.push(`File ${rel} contains forbidden pattern ${pattern}`)
        }
      }
    }
  }

  assert.deepEqual(violations, [], 'No recipient-facing release file may contain CODORQ_DB_ENGINE=sqlite or CODORQ_LOCAL_DEV startup paths')

  // 3. Check QUICK_START.md specifically
  const quickStartPath = join(stagingRoot, 'QUICK_START.md')
  assert.ok(existsSync(quickStartPath), 'QUICK_START.md must exist in release')
  const quickStartContent = readFileSync(quickStartPath, 'utf8')
  assert.match(quickStartContent, /Postgres 16\+ is required/)
  assert.match(quickStartContent, /npm run up/)
  assert.equal(/CODORQ_DB_ENGINE=sqlite/.test(quickStartContent), false)
  assert.equal(/CODORQ_LOCAL_DEV/.test(quickStartContent), false)
})
