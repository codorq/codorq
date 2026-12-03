import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ONBOARDING_FAMILIES, checkInstalledOnboardingReport, sha256 } from '../scripts/lib/onboarding-release-gate.mjs'
import { EXECUTION_AGENT_FAMILIES } from '../src/shared-agent-families.js'

test('deployment requires exact candidate/build and complete installed-client evidence for every execution family', () => {
  assert.deepEqual(ONBOARDING_FAMILIES, [...EXECUTION_AGENT_FAMILIES])
  const dir = mkdtempSync(join(tmpdir(), 'onboarding-report-'))
  try {
    const evidence = join(dir, 'process.txt')
    writeFileSync(evidence, 'fixture process evidence, never installed-client evidence')
    const context = { rootDir: dir, reportDir: dir, commit: 'candidate', buildSha256: 'build' }
    const report = {
      schemaVersion: 1, sourceCommit: 'candidate', buildSha256: 'build', contractSuite: 'pass',
      families: ONBOARDING_FAMILIES.map((family: string) => ({
        family, status: 'pass', clientVersion: 'fixture', platform: 'fixture', testedAt: '2026-10-11T00:00:00Z',
        paneId: '%42', clientPid: 42, claimedRealWork: false,
        processEvidencePath: 'process.txt', processEvidenceSha256: sha256(evidence),
        freshRegistration: 'pass', terminalBinding: 'pass', authenticatedCheckIn: 'pass', rolesAndModel: 'pass', warmResume: 'pass'
      }))
    }
    assert.deepEqual(checkInstalledOnboardingReport(report, context), [])
    for (const mutation of [
      (r: any) => { r.sourceCommit = 'old' },
      (r: any) => { r.buildSha256 = 'old' },
      (r: any) => { r.contractSuite = 'fail' },
      (r: any) => { r.families.pop() },
      (r: any) => { r.families.push(r.families[0]) },
      (r: any) => { r.families[0].status = 'unavailable' },
      (r: any) => { r.families[0].authenticatedCheckIn = 'unverified' },
      (r: any) => { r.families[0].processEvidenceSha256 = 'old' },
      (r: any) => { r.families[0].claimedRealWork = true },
      (r: any) => { r.families[0].clientPid = 0 }
    ]) {
      const changed = structuredClone(report)
      mutation(changed)
      assert.ok(checkInstalledOnboardingReport(changed, context).length > 0)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('recipient packaging enforces onboarding even with skip-build; CI calls deterministic family suite', () => {
  const packaging = readFileSync(new URL('../scripts/package-release.mjs', import.meta.url), 'utf8')
  assert.match(packaging, /if \(enforceRecipientContract && !limitedEarlyAccess\) run\('npm', \['run', 'check:deployment'\]\)/)
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  assert.match(workflow, /npm run check:onboarding/)
})


test('limited packaging refuses implicit qualification opt-out', async () => {
  const { spawnSync } = await import('node:child_process')
  const result = spawnSync(process.execPath, ['scripts/package-release.mjs', '--limited-early-access', '--skip-build'], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /requires --early-access/)
  const source = readFileSync(new URL('../scripts/package-release.mjs', import.meta.url), 'utf8')
  assert.match(source, /Fresh registration and warm-resume onboarding for Codex, Claude, Antigravity and OpenCode are unverified/)
  assert.match(source, /assertRecipientReleaseDocs\(\)/)
})
