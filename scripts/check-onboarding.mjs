#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { ONBOARDING_CONTRACT_TESTS, checkInstalledOnboardingReport, sha256 } from './lib/onboarding-release-gate.mjs'

const rootDir = process.cwd()
const owned = mkdtempSync(join(tmpdir(), 'codorq-onboarding-gate-'))
try {
  if (process.argv.includes('--deployment') && !process.env.CODORQ_ONBOARDING_REPORT) throw new Error('Deployment held: CODORQ_ONBOARDING_REPORT is required. Fixture PASS is not installed-client PASS.')
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=2', '--test-timeout=60000',
    ...ONBOARDING_CONTRACT_TESTS.map((name) => join(rootDir, 'tests', name))], {
    cwd: rootDir, stdio: 'inherit',
    env: { ...process.env, CODORQ_EVENTS_DIR: join(owned, 'events'), CODORQ_LOGGING_DIR: join(owned, 'logs') }
  })
  if (result.status !== 0) process.exitCode = result.status || 1
  else if (process.argv.includes('--deployment')) {
    const reportPath = process.env.CODORQ_ONBOARDING_REPORT
    if (!reportPath) throw new Error('Deployment held: CODORQ_ONBOARDING_REPORT is required. Fixture PASS is not installed-client PASS.')
    const file = resolve(reportPath)
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: rootDir, encoding: 'utf8' })
    if (head.status !== 0) throw new Error('Candidate source HEAD unavailable')
    const failures = checkInstalledOnboardingReport(JSON.parse(readFileSync(file, 'utf8')), {
      rootDir, reportDir: dirname(file), commit: head.stdout.trim(), buildSha256: sha256(join(rootDir, 'dist/index.js'))
    })
    if (failures.length) throw new Error(`Deployment held:\n${failures.join('\n')}`)
    console.log('Deterministic contract and exact-build installed-client onboarding report PASS')
  } else console.log('Deterministic onboarding contract PASS; installed-client verification remains a separate deployment gate')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally { rmSync(owned, { recursive: true, force: true }) }
