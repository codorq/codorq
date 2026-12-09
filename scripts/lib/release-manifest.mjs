// The reviewed contents of the internal release archive.
//
// Kept apart from the stager so the manifest can be asserted directly. What ships to people outside
// this repository is exactly the kind of decision that should be readable and testable on its own,
// rather than inferred from the middle of a build script.
//
// Source: docs/operations/RELEASE_AUDIT_2026-09-04.md section 4.

import { readFileSync } from 'node:fs'

/** Copied verbatim into the archive. A missing entry fails the build. */
export const allowedEntries = [
  'dist',
  'web/dist',
  'templates/skills',
  'templates/wezterm/codorq-window-title.lua',

  'LICENSE',
  'README.md',
  'SECURITY.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'mcp.example.json',
  'mcp.example.remote.json',
  'package.json',
  'package-lock.json',
  '.nvmrc',

  'docs/assets/shipments-parallel-qa.png',

  'docs/user/GETTING_STARTED.md',
  'docs/user/FAQ.md',
  'docs/user/WEZTERM_WINDOW_TITLES.md',
  'docs/user/QUICK_START.md',
  'docs/user/QUICK_START.html',
  'docs/user/CONFIGURATION.md',
  'docs/user/TASK_COMPLETION_AND_DELIVERY.md',
  'docs/user/UI_GLOSSARY.md',
  'docs/user/TOOLS_REFERENCE.md',
  'docs/user/TMUX_OPERATOR_CHEATSHEET.md',
  'docs/user/BACKUP_AND_RESTORE.md',
  'docs/user/MEMORY_STATUS.md',
  'docs/user/PREFLIGHT_SMOKE_MATRIX.md',
  'docs/user/USER_MANUAL.md',
  'docs/user/USER_MANUAL.html',
  'docs/user/CLAUDE_CLI_VERBOSITY.md',
  'docs/user/RELEASE_PLANNING_OPERATOR_GUIDE.md',

  'docs/agents/AGENT_GUIDELINES.md',
  'docs/agents/ROLE_GUIDES.md',
  'docs/agents/MULTI_AGENT_PLAN_EXECUTION.md',
  'docs/agents/FAMILY_GUIDELINES.md',
  'docs/agents/PLANNING_PROTOCOL.md',
  'docs/agents/QA_STRATEGY.md',
  'docs/agents/SUMMARY_TASK_BRIEFS.md',
  'docs/agents/TASK_INITIATION_PROTOCOL.md',
  'docs/agents/CONTEXT_DIRECTIVE_PROTOCOL.md',

  'docs/architecture/ARCHITECTURE.md',
  'docs/architecture/TERMINAL_CONTROL_PLANE.md',
  'docs/architecture/EXECUTION_MODEL.md',
  'docs/architecture/STORAGE_BOUNDARY.md',
  'docs/architecture/OPERATOR_FEED_CONTRACT.md',
  'docs/architecture/PROGRESSIVE_DISCLOSURE_POLICY.md',

  'docs/memory/MEMORY_VNEXT.md',
  'docs/memory/MEMORY_LOOP.md',

  // Dated calibration evidence linked by the shipped configuration and role guides.
  'docs/research/MODEL_CATALOG_2026-11-14.md',
  'docs/research/MODEL_CATALOG_2026-11-21.md',

  'scripts/wezterm-title-setup.mjs',
  'scripts/agent-tab-title.mjs',
  'scripts/antigravity-native-hook.mjs',
  'scripts/channel-inbox-check.mjs',
  'scripts/channel-inbox-poller.mjs',
  'scripts/channel-presence-heartbeat.mjs',
  'scripts/codex-notify.mjs',
  'scripts/db-backup.sh',
  'scripts/ensure-node-version.mjs',
  'scripts/hooks',
  'scripts/lib',
  'scripts/package-release.mjs',
  'scripts/postgres-init.mjs',
  'scripts/opencode-terminal-adapter.mjs',
  'scripts/precompact-flush.mjs',
  'scripts/prompts',
  'scripts/semantic',
  'scripts/session-channel-presence.mjs',
  'scripts/session-end-capture.mjs',
  'scripts/session-start-summary.mjs'
]

/**
 * Included when present, skipped when not. Empty for 0.4.0: the threat model
 * (docs/security/THREAT_MODEL_2026-09-03.md) is excluded by lead ruling until it is refreshed and
 * independently reviewed, because it still marks controls this archive ships as missing and names a
 * socket path the runtime no longer uses. docs/operations/AUTOMATION.md is excluded outright: the
 * launchd and automation scripts it documents are on the forbidden-path list.
 */
export const optionalEntries = []

/**
 * Links in shipped documentation that point at material the archive deliberately does not carry.
 * Rewritten in the staged copy only, so the git README keeps pointing at the full design document
 * while an archive recipient is sent to the one that actually travels with it. Anything not listed
 * here and not resolvable is a build failure rather than a silently dead link (audit finding D1).
 */
export const stagedLinkRewrites = [
  { file: 'README.md', from: 'ARCHITECTURE_AND_RUNTIME_DESIGN.md', to: 'docs/architecture/ARCHITECTURE.md' },
  // The public source entry documents move from docs/release/ to the engineering archive root.
  { file: 'START_HERE.md', from: '../user/QUICK_START.md', to: 'docs/user/QUICK_START.md' },
  { file: 'START_HERE.md', from: '../user/BACKUP_AND_RESTORE.md', to: 'docs/user/BACKUP_AND_RESTORE.md' },
  { file: 'RELEASE_NOTES.md', from: '../user/BACKUP_AND_RESTORE.md', to: 'docs/user/BACKUP_AND_RESTORE.md' },
  { file: 'RELEASE_NOTES.md', from: '../user/QUICK_START.md', to: 'docs/user/QUICK_START.md' },
  { file: 'RELEASE_NOTES.md', from: '../../CHANGELOG.md', to: 'CHANGELOG.md' },
  { file: 'RELEASE_HISTORY.md', from: '../user/BACKUP_AND_RESTORE.md', to: 'docs/user/BACKUP_AND_RESTORE.md' },
  // The memory documents ship inside the presentation suite, flat, rather than under docs/memory.
  { file: 'docs/architecture/ARCHITECTURE.md', from: '../memory/MEMORY_SYSTEM_GUIDE.md', to: '../../product-presentation/MEMORY_SYSTEM_GUIDE.md' },
  { file: 'docs/architecture/ARCHITECTURE.md', from: '../memory/MEMORY_SCOPE_CONTRACT.md', to: '../../product-presentation/MEMORY_SCOPE_CONTRACT.md' },
  { file: 'docs/architecture/ARCHITECTURE.md', from: '../memory/MEMORY_DISTILLATION_PLAN.md', to: '../../product-presentation/MEMORY_DISTILLATION_PLAN.md' },
  { file: 'docs/user/FAQ.md', from: '../memory/MEMORY_SCOPE_CONTRACT.md', to: '../../product-presentation/MEMORY_SCOPE_CONTRACT.md' },
  // A directory link resolves in the source tree but names no document; send it to the shared skill.
  { file: 'docs/user/FAQ.md', from: '../../templates/skills/', to: '../../templates/skills/codorq/SKILL.md' },
  // The engineering archive copies source skills, unlike the recipient overlay which installs
  // a guide beside each skill. Resolve their local-guide links to the shipped shared guide.
  ...['codorq-antigravity', 'codorq-claude', 'codorq-codex', 'codorq-lead', 'codorq-reviewer', 'multi-agent-plan-execution'].map((skill) => ({
    file: `templates/skills/${skill}/SKILL.md`, from: 'RECIPIENT_GUIDE.md', to: '../codorq/RECIPIENT_GUIDE.md'
  }))
]

/** Preserve section anchors when redirecting a staged Markdown link. */
export function rewriteRelativeLink(markdown, from, to) {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return markdown.replace(new RegExp(`\\]\\(${escaped}(#[^)]*)?\\)`, 'g'), (_, anchor = '') => `](${to}${anchor})`)
}

/**
 * Links in shipped documentation whose targets are repository-internal (plans, reviews, drafts,
 * historical design notes) and deliberately not in the archive. In the staged copy the link becomes
 * plain text naming the source-checkout path, so a recipient is told where the document lives
 * instead of being sent to a file that is not there. The list is explicit on purpose: a dangling
 * link that is not named here fails the build (task ce97cb6d, audit 2e04e515).
 */
export const sourceOnlyLinks = [
  // The 1.0 compatibility contract and Support guide are public source documentation, not part of the engineering archive.
  { file: 'CHANGELOG.md', targets: ['docs/user/PUBLIC_PRODUCT_CONTRACT.md', 'SUPPORT.md'] },
  { file: 'README.md', targets: ['docs/plans/CONSOLIDATION_PLAN_2026-10-15.md', 'docs/agents/CONTEXT_COMPOSITION_QUALIFICATION.md', 'docs/user/PUBLIC_PRODUCT_CONTRACT.md', 'SUPPORT.md'] },
  { file: 'RELEASE_NOTES.md', targets: ['../../SUPPORT.md'] },
  { file: 'docs/user/FAQ.md', targets: ['PUBLIC_PRODUCT_CONTRACT.md'] },
  { file: 'docs/user/MEMORY_STATUS.md', targets: ['../plans/CONSOLIDATION_PLAN_2026-10-15.md'] },
  { file: 'docs/user/USER_MANUAL.md', targets: ['SCREEN_DRIVEN_USER_MANUAL_DRAFT.md'] },
  { file: 'docs/user/GETTING_STARTED.md', targets: ['SCREEN_DRIVEN_USER_MANUAL_DRAFT.md', '../operations/AUTOMATION.md', '../agents/CONTEXT_COMPOSITION_QUALIFICATION.md', '../../ARCHITECTURE_AND_RUNTIME_DESIGN.md', '../../SUPPORT.md'] },
  { file: 'docs/agents/AGENT_GUIDELINES.md', targets: ['../../SUPPORT.md'] },
  { file: 'docs/user/CONFIGURATION.md', targets: ['../architecture/SHARED_RUNTIME_SQLITE_CONTENTION.md', '../agents/CONTEXT_COMPOSITION_QUALIFICATION.md'] },
  { file: 'docs/user/TOOLS_REFERENCE.md', targets: ['../memory/MEMORY_PHASE1_PLAN.md', '../architecture/MCP_TOOL_PROFILES.md', '../agents/CONTEXT_COMPOSITION_QUALIFICATION.md'] },
  // Exact-candidate qualification history is source evidence, not an installed-client contract.
  ...['AGENT_GUIDELINES.md', 'ROLE_GUIDES.md', 'MULTI_AGENT_PLAN_EXECUTION.md'].map((file) => ({
    file: `docs/agents/${file}`, targets: ['CONTEXT_COMPOSITION_QUALIFICATION.md']
  })),
  // The shipped loop guide retains a reference to an unexecuted, source-only admission recipe.
  { file: 'docs/memory/MEMORY_LOOP.md', targets: ['MEMORY_LOOP_STACK_V2.md'] },
  { file: 'docs/agents/TASK_INITIATION_PROTOCOL.md', targets: ['../templates/PLAN_DRAFT_TEMPLATE.md'] },
  {
    file: 'docs/architecture/ARCHITECTURE.md',
    targets: [
      '../operations/AUTOMATION.md',
      '../user/SCREEN_DRIVEN_USER_MANUAL_DRAFT.md',
      '../plans/UI_POLISH_BACKLOG.md',
      '../../ARCHITECTURE_AND_RUNTIME_DESIGN.md',
      '../reviews/TEMP_MULTI_AGENT_REVIEW_CONTEXT.md',
      '../reviews/UI_OPERATOR_DASHBOARD_AUDIT_2026-05-13.md',
      '../reviews/UI_OPERATOR_DASHBOARD_AUDIT_2026-05-14.md',
      '../plans/UI_OPERATOR_DASHBOARD_RECOVERY_PLAN_2026-05-19.md',
      '../plans/POSTGRES_MIGRATION_PLAN.md',
      'SHARED_RUNTIME_SQLITE_CONTENTION.md'
    ]
  }
]

/**
 * Every staged markdown document outside the built output has its relative links checked. The
 * previous two-file list let twenty-one dead links ship in documents it did not name.
 */
export function isLinkCheckedDocument(relativePath) {
  return relativePath.endsWith('.md') && !relativePath.startsWith('dist/') && !relativePath.startsWith('web/dist/')
}

/**
 * The archive ships built output and no sources, so `npm run dev -- <command>` cannot work for a
 * recipient. In staged recipient-facing documents it becomes `node dist/index.js <command>` for the
 * commands the built CLI actually exposes; an unlisted command is left alone and fails the build.
 */
export const packagedCliCommands = [
  'terminal-evidence',
  'agent-register', 'agent-setup', 'agent-teardown', 'agent-update', 'c', 'channel-post', 'diagnostics', 'feedback',
  'hooks-doctor', 'hooks-install', 'ingest-antigravity', 'ingest-claude', 'ingest-codex',
  'memory-backfill-embeddings', 'memory-rebuild-index', 'migrate-sqlite-to-postgres', 'skills-sync',
  'agent-family-policy-get', 'agent-family-policy-set',
  'workspace-list', 'workspace-resolve', 'workspace-upsert'
]

/**
 * Sentences in shipped documents that describe the source checkout and read wrongly beside the
 * rewritten commands. Applied to the staged copy only.
 */
export const stagedTextRewrites = [
  { file: 'README.md', from: 'Run the CLI from TypeScript during development:', to: 'Run the CLI from the built output:' }
]

export function isRecipientInstructionDocument(relativePath) {
  return relativePath === 'README.md'
    || /^docs\/.*\.(?:md|html)$/.test(relativePath)
    || /^templates\/skills\/.*\.md$/.test(relativePath)
}

export const forbiddenPathParts = new Set([
  '.git',
  '.codorq',
  '.agents',
  '.antigravitycli',
  '.claude',
  '.codex',
  '.idea',
  'node_modules',
  'src',
  'tests',
  'test-results',
  'release',
  'tmp',
  'tmp-qa-test',
  'docs/reviews',
  'docs/presentation',
  'docs/rendered',
  'docs/brainstorming',
  'docs/research',
  'docs/plans',
  'docs/archive',
  'docs/ots-2026',
  'docs/branding',
  'docs/diagnostics',
  'templates/skills.bak-2026-05-18',
  'scripts/launchd',
  'scripts/automation'
])

export const forbiddenNamePatterns = [
  /^report\..*\.json$/,
  /^codorq-diagnostics-.*\.md$/,
  /^CODORQ_SESSION_RECOVERY\.md$/,
  /^LEAD_HANDOVER.*\.md$/,
  /^(?:AGENTS|CLAUDE|CLAUDE\.local|GEMINI)\.md$/,
  /^\.env/,
  /^memory\.db$/,
  /(?:^|\/).*\.db$/,
  /(?:^|\/).*\.sqlite$/,
  /(?:^|\/).*\.jsonl$/,
  /(?:^|\/).*\.log$/,
  /(?:^|\/).*\.mp4$/
]

export const forbiddenContentPatterns = [
  /\/Users\//
]

// Operator-specific identifiers (account names, employer or client domains, workspace ids) must not
// ship, and must not be spelled out in this public file either, so they come from an inventory kept
// outside the repository: CODORQ_PRIVATE_IDENTIFIERS_FILE, one literal term per line, matched
// case-insensitively. An unset path yields no terms; the release packager refuses that case itself.
export function readPrivateIdentifierPatterns(file = process.env.CODORQ_PRIVATE_IDENTIFIERS_FILE) {
  if (!file) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((term) => new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'))
}

/** Why this staged path is not allowed, or null when it is fine. */
export function findPathViolation(relativePath) {
  // Approved engineering-archive documents; the recipient contract still applies separately.
  if (
    relativePath === 'docs/research/MODEL_CATALOG_2026-11-14.md'
    || relativePath === 'docs/research/MODEL_CATALOG_2026-11-21.md'
  ) return null
  const segments = relativePath.split('/')
  for (let i = 0; i < segments.length; i += 1) {
    const partial = segments.slice(0, i + 1).join('/')
    if (forbiddenPathParts.has(partial) || forbiddenPathParts.has(segments[i])) {
      return `forbidden path: ${relativePath}`
    }
  }
  const name = segments[segments.length - 1]
  if (forbiddenNamePatterns.some((pattern) => pattern.test(name) || pattern.test(relativePath))) {
    return `forbidden file name: ${relativePath}`
  }
  return null
}

/**
 * Relative markdown link targets in one document, without anchors, external URLs or mailto.
 * An anchor-only link (`#section`) points within the same file and needs no target.
 */
export function extractRelativeLinks(markdown) {
  const targets = []
  const pattern = /\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  let match
  while ((match = pattern.exec(markdown)) !== null) {
    const raw = match[1]
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) continue
    if (raw.startsWith('#')) continue
    const target = raw.split('#')[0]
    if (!target) continue
    targets.push(target)
  }
  return targets
}
