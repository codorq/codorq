// The recipient artifact contract, as code.
//
// Authority: maintainer-skills/codorq-internal-release/references/recipient-contract.md. That file
// says the most recently distributed early-access archive is the final authority; this module is its
// executable form, so a build cannot ship a path the contract does not name. It is deliberately an
// allowlist: a path that is merely public or useful to developers is not allowed by that fact.

import { posix } from 'node:path'

export const recipientTopLevelFiles = new Set([
  '.nvmrc',
  'BACKUP_AND_RESTORE.md',
  'CONFIGURATION.md',
  'CONTENTS.md',
  'LICENSE',
  'QUICK_START.md',
  'README.md',
  'RELEASE_HISTORY.md',
  'RELEASE_NOTES.md',
  'SECURITY.md',
  'START_HERE.html',
  'THIRD_PARTY_NOTICES.txt',
  'USER_MANUAL.md',
  'USER_MANUAL.html',
  'mcp.example.json',
  'mcp.example.remote.json',
  'package.json',
  'package-lock.json'
])

// Task 38709502 explicitly restores this opt-in terminal integration and its setup guide.
// Approve exact files only; other WezTerm assets and user documentation remain excluded.
export const approvedTerminalFiles = new Set([
  'templates/wezterm/codorq-window-title.lua',
  'docs/user/WEZTERM_WINDOW_TITLES.md'
])

/** Recipient skills ship `SKILL.md` and its recipient guide. Anything else needs an approval entry here. */
export const approvedSkillSupportFiles = new Set([])

/** Release-engineering skills are maintainer-only and never ship, wherever they are found. */
export const releaseEngineeringSkills = new Set(['codorq-internal-release'])

const nestedArchive = /\.(?:zip|tgz|tar|tar\.gz|gz|7z|rar)$/i
const sourceOrDeclaration = /\.(?:d\.ts|d\.mts|d\.cts|map|ts|tsx|mts|cts)$/

/**
 * Why `relativePath` is not allowed in a recipient archive, or null when the contract allows it.
 * `runtimeScripts` is the set of script paths the shipped runtime needs (see
 * release-runtime-scripts.mjs); `scripts/` is allowed only for those, since the contract admits only
 * scripts "required by the shipped runtime, hooks, backup, skill synchronization, optional semantic
 * search, and terminal integration".
 */
export function findRecipientContractViolation(relativePath, { runtimeScripts = new Set() } = {}) {
  const raw = relativePath.split('\\').join('/')
  // Match on the path the archive would actually contain, so `dist/../CHANGELOG.md` is judged as
  // `CHANGELOG.md`, and refuse anything that is absolute or still leaves the archive root.
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return `absolute path: ${raw}`
  const path = posix.normalize(raw)
  if (path === '.' || path.split('/').includes('..')) return `path leaves the archive root: ${raw}`
  if (nestedArchive.test(path)) return `nested archive: ${path}`

  if (!path.includes('/')) {
    return recipientTopLevelFiles.has(path) ? null : `not a recipient top-level file: ${path}`
  }

  if (path.startsWith('dist/') || path.startsWith('web/dist/')) {
    return sourceOrDeclaration.test(path) ? `declaration, map or source file in built output: ${path}` : null
  }
  if (approvedTerminalFiles.has(path)) return null
  if (path === 'docs/user/QUICK_START.md' || path === 'docs/user/QUICK_START.html') return null
  if (path.startsWith('licenses/')) return null
  if (path === 'product-presentation/index.html') return null

  if (path.startsWith('scripts/')) {
    return runtimeScripts.has(path) ? null : `script not required by the shipped runtime: ${path}`
  }

  if (path.startsWith('templates/skills/')) {
    const [, , skill, ...rest] = path.split('/')
    if (releaseEngineeringSkills.has(skill)) return `release-engineering skill: ${path}`
    const name = rest.join('/')
    if (name === 'SKILL.md' || name === 'RECIPIENT_GUIDE.md' || approvedSkillSupportFiles.has(path)) return null
    return `skill support file without recipient approval: ${path}`
  }

  return `outside the recipient contract: ${path}`
}
