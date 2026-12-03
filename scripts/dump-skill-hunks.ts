import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { diffSkillHunks, type SkillDriftHunk } from '../src/core/skill-drift-check.js'

const repoRoot = process.cwd()
const shippedRoot = join(repoRoot, 'templates', 'skills')

const installRoots: Record<string, string> = {
  claude: join(homedir(), '.claude', 'skills'),
  codex: join(homedir(), '.codex', 'skills'),
  antigravity: join(homedir(), '.gemini', 'antigravity', 'skills')
}

const families = Object.keys(installRoots)
const skills = readdirSync(shippedRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .filter((name) => existsSync(join(shippedRoot, name, 'SKILL.md')))
  .sort()

const isScopedToOtherFamily = (skill: string, family: string): boolean =>
  families.some((other) => other !== family && skill === `codorq-${other}`)

const allDiffs: Record<string, SkillDriftHunk[]> = {}

for (const skill of skills) {
  const shippedPath = join(shippedRoot, skill, 'SKILL.md')
  const shippedContent = readFileSync(shippedPath, 'utf8')
  for (const [family, installRoot] of Object.entries(installRoots)) {
    if (!existsSync(installRoot)) continue
    if (isScopedToOtherFamily(skill, family)) continue
    const installedPath = join(installRoot, skill, 'SKILL.md')
    if (!existsSync(installedPath)) continue
    const installedContent = readFileSync(installedPath, 'utf8')
    if (shippedContent === installedContent) continue
    const hunks = diffSkillHunks(shippedContent, installedContent)
    allDiffs[`[${family}] ${skill}`] = hunks
  }
}

console.log(JSON.stringify(allDiffs, null, 2))
