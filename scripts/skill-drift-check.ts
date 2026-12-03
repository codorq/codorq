#!/usr/bin/env node
// Reports drift between shipped skill templates (templates/skills/) and the copies installed
// under each agent family's skill root. Run this before assuming a repo-side skill change is
// live, or after any skill edit to check it actually reached the family roots that read it.
//
//   npm run skills:drift-check
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanSkillDrift, formatSkillDriftReport } from '../src/core/skill-drift-check.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(__dirname, '..')
const shippedRoot = join(repoRoot, 'templates', 'skills')

const installRoots: Record<string, string> = {
  claude: join(homedir(), '.claude', 'skills'),
  codex: join(homedir(), '.codex', 'skills'),
  antigravity: join(homedir(), '.gemini', 'antigravity', 'skills')
}

const report = scanSkillDrift(shippedRoot, installRoots)
console.log(formatSkillDriftReport(report))

const hasDrift = report.entries.some((entry) => entry.direction !== 'in_sync')
process.exit(hasDrift ? 1 : 0)
