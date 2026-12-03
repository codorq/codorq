#!/usr/bin/env node
// Codorq-owned fixed startup burden per role profile versus legacy-full, from the current build.
//
//   npm run build && node scripts/profile-surface-table.mjs <evidence-dir>
//
// Writes the provenance receipts startup-context-profile.ts requires for the clean HEAD and its
// dist/, runs it once per role profile (the first run also measures legacy-full), keeps every raw
// JSON report in <evidence-dir>, and prints one table. Skill bytes come from the shipped
// templates/skills sources; the installed ~/.claude copies the profiler reads are shown only as
// drift. Bytes/4 is an estimate, not a tokenizer count.
import { spawnSync, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(process.argv[2] || '')
if (!process.argv[2]) {
  console.error('usage: node scripts/profile-surface-table.mjs <evidence-dir>')
  process.exit(2)
}
mkdirSync(outDir, { recursive: true, mode: 0o700 })

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const distFiles = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name)
  return statSync(path).isDirectory() ? distFiles(path) : [path]
})

const artifacts = Object.fromEntries(distFiles(join(repoRoot, 'dist')).map((path) => [relative(repoRoot, path), sha256(path)]))
const sourceCommit = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const receipt = join(outDir, 'build-artifacts.json')
const report = join(outDir, 'onboarding-report.json')
writeFileSync(receipt, JSON.stringify({ artifacts }, null, 1) + '\n')
writeFileSync(report, JSON.stringify({ sourceCommit, buildSha256: artifacts['dist/index.js'] }, null, 1) + '\n')

const env = { ...process.env }
for (const name of ['TMUX', 'TMUX_PANE', 'CODORQ_WORKSPACE_ID']) delete env[name]

const rows = []
let legacyBytes
for (const role of ['worker', 'reviewer', 'qa', 'lead']) {
  const args = ['--import', 'tsx', 'scripts/startup-context-profile.ts', '--artifact-receipt', receipt, '--onboarding-report', report, '--role', role, '--json']
  if (!legacyBytes) args.push('--compare-legacy')
  const run = spawnSync(process.execPath, args, { cwd: repoRoot, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (run.status !== 0) {
    console.error(`profile ${role} failed: ${run.stderr}`)
    process.exit(1)
  }
  writeFileSync(join(outDir, `profile-${role}.json`), run.stdout)
  const profile = JSON.parse(run.stdout)
  legacyBytes ??= profile.legacyComparison.bytes
  const installed = profile.components
    .filter((c) => c.key === 'codorq_canonical_skill' || c.key === 'codorq_role_skill')
    .reduce((sum, c) => sum + c.bytes, 0)
  const skills = ['codorq', `codorq-${role}`]
    .reduce((sum, name) => sum + statSync(join(repoRoot, 'templates', 'skills', name, 'SKILL.md')).size, 0)
  rows.push({ role, tools: profile.measurement.tools, manifest: profile.measurement.bytes, skills, installed })
}

const pct = (now, before) => `${(100 * (1 - now / before)).toFixed(1)}%`
console.log(`source ${sourceCommit}; legacy-full manifest ${legacyBytes} B; skills from templates/skills; bytes/4 is an estimate`)
console.log('role      tools  manifest B  vs legacy  skills B  owned total B  vs legacy  ~tokens  installed skills B')
for (const { role, tools, manifest, skills, installed } of rows) {
  const total = manifest + skills
  console.log(
    `${role.padEnd(9)} ${String(tools).padStart(5)}  ${String(manifest).padStart(10)}  ${pct(manifest, legacyBytes).padStart(9)}` +
    `  ${String(skills).padStart(8)}  ${String(total).padStart(13)}  ${pct(total, legacyBytes + skills).padStart(9)}` +
    `  ${String(Math.round(total / 4)).padStart(7)}  ${String(installed).padStart(18)}${installed === skills ? '' : ' (drift)'}`
  )
}
