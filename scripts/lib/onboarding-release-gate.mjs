import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

export const ONBOARDING_FAMILIES = ['codex', 'claude', 'antigravity', 'opencode']
export const ONBOARDING_CONTRACT_TESTS = [
  'identity-diagnostics.test.ts', 'hooks-wiring.test.ts', 'antigravity-native-hook.test.ts',
  'family-onboarding-contract.test.ts', 'onboarding-release-gate.test.ts', 'plain-c-onboarding.test.ts',
  'codex-bootstrap.test.ts', 'codex-fresh-bootstrap.test.ts', 'session-start-bound-identity.test.ts',
  'mcp-identity-adopt.test.ts', 'mcp-identity-recovery.test.ts',
  'mcp-identity-reclaim.test.ts', 'identity-continuity-reclaim.test.ts',
  'clear-identity-continuity.test.ts', 'identity-mint-ancestry-diagnostics.test.ts',
  'pane-identity-adoption.test.ts', 'session-channel-presence.test.ts'
]
export const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

// A recorded fixture PASS never satisfies the installed-client deployment boundary.
export function checkInstalledOnboardingReport(report, { rootDir, commit, buildSha256, reportDir }) {
  const failures = []
  if (report?.schemaVersion !== 1) failures.push('schemaVersion must be 1')
  if (report?.sourceCommit !== commit) failures.push('sourceCommit does not match candidate HEAD')
  if (report?.buildSha256 !== buildSha256) failures.push('buildSha256 does not match dist/index.js')
  if (report?.contractSuite !== 'pass') failures.push('deterministic contract suite must pass separately')
  if (!Array.isArray(report?.families)) return [...failures, 'families must be an explicit per-family array']
  for (const family of ONBOARDING_FAMILIES) {
    const rows = report.families.filter((row) => row.family === family)
    if (rows.length !== 1) { failures.push(`${family}: exactly one record required`); continue }
    const row = rows[0]
    if (row.status !== 'pass') { failures.push(`${family}: installed-client ${row.status || 'unverified'} (${row.reason || 'no evidence'})`); continue }
    for (const key of ['clientVersion', 'platform', 'testedAt', 'processEvidencePath', 'processEvidenceSha256']) {
      if (typeof row[key] !== 'string' || !row[key].trim()) failures.push(`${family}: ${key} required`)
    }
    if (!/^%\d+$/.test(row.paneId || '') || !Number.isSafeInteger(row.clientPid) || row.clientPid <= 1) failures.push(`${family}: owned pane/client process proof required`)
    if (row.claimedRealWork !== false) failures.push(`${family}: smoke must not claim real work`)
    for (const key of ['freshRegistration', 'terminalBinding', 'authenticatedCheckIn', 'rolesAndModel', 'warmResume']) {
      if (row[key] !== 'pass') failures.push(`${family}: ${key} not verified`)
    }
    if (row.processEvidencePath) {
      const file = resolve(reportDir || rootDir, row.processEvidencePath)
      if (!existsSync(file) || sha256(file) !== row.processEvidenceSha256) failures.push(`${family}: process evidence missing or checksum mismatch`)
    }
  }
  if (report.families.some((row) => !ONBOARDING_FAMILIES.includes(row.family))) failures.push('unknown client family')
  return failures
}
