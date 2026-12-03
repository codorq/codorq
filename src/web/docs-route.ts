import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

// The shipped operator documentation a browser may open from the Help page (task eff64805). Only
// these exact URLs are served, read-only, from the installation root; nothing in the request
// names a file. A release package keeps the docs/release files at its root, so those fall back
// there.
const USER_DOCS = [
  'GETTING_STARTED.md', 'QUICK_START.md', 'QUICK_START.html', 'USER_MANUAL.md', 'USER_MANUAL.html', 'CONFIGURATION.md',
  'UI_GLOSSARY.md', 'TOOLS_REFERENCE.md', 'BACKUP_AND_RESTORE.md', 'TMUX_OPERATOR_CHEATSHEET.md',
  'WEZTERM_WINDOW_TITLES.md', 'CLAUDE_CLI_VERBOSITY.md', 'RELEASE_PLANNING_OPERATOR_GUIDE.md', 'PREFLIGHT_SMOKE_MATRIX.md', 'MEMORY_STATUS.md'
]
const AGENT_DOCS = [
  'AGENT_GUIDELINES.md', 'ROLE_GUIDES.md', 'FAMILY_GUIDELINES.md', 'MULTI_AGENT_PLAN_EXECUTION.md',
  'PLANNING_PROTOCOL.md', 'TASK_INITIATION_PROTOCOL.md', 'SUMMARY_TASK_BRIEFS.md', 'QA_STRATEGY.md'
]
const RELEASE_DOCS = ['START_HERE.md', 'START_HERE.html', 'RELEASE_NOTES.md', 'RELEASE_HISTORY.md']

/** URL path -> installation-relative candidates, first existing file wins. */
export const SHIPPED_DOC_ROUTES: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ['/docs/README.md', ['README.md']],
  ['/docs/CHANGELOG.md', ['CHANGELOG.md']],
  ...USER_DOCS.map((file) => [`/docs/user/${file}`, [join('docs', 'user', file)]] as const),
  ...AGENT_DOCS.map((file) => [`/docs/agents/${file}`, [join('docs', 'agents', file)]] as const),
  ...RELEASE_DOCS.map((file) => [`/docs/release/${file}`, [join('docs', 'release', file), file]] as const)
])

export type ShippedDoc = { path: string; contentType: string }

/**
 * The file and content type for an allowlisted documentation URL, or null. Markdown is served as
 * plain text so any browser shows it instead of downloading it; HTML guides render as pages.
 */
export function resolveShippedDoc(rootDir: string, pathname: string): ShippedDoc | null {
  const candidates = SHIPPED_DOC_ROUTES.get(pathname)
  if (!candidates) return null
  for (const relative of candidates) {
    const path = join(rootDir, relative)
    if (existsSync(path) && statSync(path).isFile()) {
      return { path, contentType: path.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8' }
    }
  }
  return null
}
