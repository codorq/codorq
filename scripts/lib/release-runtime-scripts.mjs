// Which scripts the recipient archive must carry.
//
// The recipient contract admits only "scripts and transitive helpers required by the shipped runtime,
// hooks, backup, skill synchronization, optional semantic search, and terminal integration". A fixed
// list goes stale: the hooks gained helpers after the 0.4.2 archive was cut, and a hook that cannot
// find its helper fails quietly. This computes the set from the entry points instead, and refuses to
// ship a runtime that reaches a helper the contract excludes or a file that does not exist.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'

/** Scripts the runtime launches directly, taken from the distributed archive's shipped surface. */
export const runtimeScriptRoots = [
  'scripts/wezterm-title-setup.mjs',
  'scripts/agent-tab-title.mjs',
  'scripts/antigravity-native-hook.mjs',
  'scripts/channel-inbox-check.mjs',
  'scripts/channel-inbox-poller.mjs',
  'scripts/channel-presence-heartbeat.mjs',
  'scripts/codex-notify.mjs',
  'scripts/db-backup.sh',
  'scripts/ensure-node-version.mjs',
  'scripts/opencode-terminal-adapter.mjs',
  'scripts/postgres-init.mjs',
  'scripts/precompact-flush.mjs',
  'scripts/session-channel-presence.mjs',
  'scripts/session-end-capture.mjs',
  'scripts/session-start-summary.mjs'
]

/** Directories shipped whole: every hook, the poll prompts and the optional semantic helper. */
export const runtimeScriptDirs = ['scripts/hooks', 'scripts/prompts', 'scripts/semantic']

/** Packaging, CI, test and source-build helpers: a runtime that needs one is a contract conflict. */
const excludedFromRecipients = [
  /^scripts\/package-/,
  /^scripts\/lib\/release-/,
  /^scripts\/run-tests\./,
  /^scripts\/ensure-sqlite-abi\./,
  /^scripts\/launchd\//,
  /^scripts\/automation\//,
  /\.d\.(?:mts|cts|ts)$/
]

const scriptExtension = /\.(?:mjs|js|cjs|sh)$/

function walkFiles(rootDir, relativeDir) {
  const absolute = join(rootDir, relativeDir)
  if (!existsSync(absolute)) return []
  const files = []
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const relative = posix.join(relativeDir, entry.name)
    if (entry.isDirectory()) files.push(...walkFiles(rootDir, relative))
    else if (entry.isFile()) files.push(relative)
  }
  return files
}

/** Repo-relative paths one script refers to: relative imports, `$SCRIPT_DIR/` helpers, `scripts/` literals. */
export function referencedScripts(relativePath, text) {
  const baseDir = posix.dirname(relativePath)
  const found = new Set()
  const add = (target) => found.add(posix.normalize(posix.join(baseDir, target)))
  if (/\.(?:mjs|js|cjs)$/.test(relativePath)) {
    for (const match of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|new URL\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) add(match[1])
  }
  if (relativePath.endsWith('.sh')) {
    for (const match of text.matchAll(/\$\{?SCRIPT_DIR\}?\/([A-Za-z0-9_./-]+\.(?:mjs|js|cjs|sh))/g)) add(match[1])
  }
  for (const match of text.matchAll(/\bscripts\/[A-Za-z0-9_./-]+\.(?:mjs|js|cjs|sh)\b/g)) found.add(match[0])
  return [...found]
}

/**
 * The recipient script set for the checkout at `rootDir`: the entry points plus everything they
 * reach. `unresolved` names references that point at a missing file; `excluded` names references the
 * contract keeps out of recipient archives. Both must be empty for a build to proceed.
 */
export function collectRuntimeScripts(rootDir) {
  const queue = [...runtimeScriptRoots]
  for (const dir of runtimeScriptDirs) queue.push(...walkFiles(rootDir, dir))
  const files = new Set()
  const unresolved = []
  const excluded = []
  while (queue.length > 0) {
    const current = queue.shift()
    if (files.has(current)) continue
    const absolute = join(rootDir, current)
    if (!existsSync(absolute) || !statSync(absolute).isFile()) {
      unresolved.push(current)
      continue
    }
    if (excludedFromRecipients.some((pattern) => pattern.test(current))) {
      excluded.push(current)
      continue
    }
    files.add(current)
    if (!scriptExtension.test(current)) continue
    for (const target of referencedScripts(current, readFileSync(absolute, 'utf8'))) {
      if (target.startsWith('scripts/') && !files.has(target)) queue.push(target)
    }
  }
  return { files: [...files].sort(), unresolved: [...new Set(unresolved)].sort(), excluded: [...new Set(excluded)].sort() }
}
