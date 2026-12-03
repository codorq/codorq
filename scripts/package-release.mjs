#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, cpSync, renameSync, utimesSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, resolve } from 'node:path'
import {
  allowedEntries,
  extractRelativeLinks,
  findPathViolation,
  forbiddenContentPatterns,
  isLinkCheckedDocument,
  isRecipientInstructionDocument,
  optionalEntries,
  packagedCliCommands,
  readPrivateIdentifierPatterns,
  rewriteRelativeLink,
  sourceOnlyLinks,
  stagedLinkRewrites,
  stagedTextRewrites
} from './lib/release-manifest.mjs'
import { overlayBaselineRelease, writeContentsGuide } from './lib/release-overlay.mjs'
import { findRecipientContractViolation } from './lib/release-recipient-contract.mjs'
import { collectRuntimeScripts } from './lib/release-runtime-scripts.mjs'
import {
  buildPresentationSuite,
  PRESENTATION_SNAPSHOT_COMMIT,
  PRESENTATION_SNAPSHOT_LABEL,
  PRESENTATION_SUITE_ENTRY
} from './lib/release-presentation-suite.mjs'
import { spawnSync } from 'node:child_process'

const rootDir = process.cwd()
const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'))
const version = pkg.version || '0.0.0'
const earlyAccess = process.argv.includes('--early-access')
const limitedEarlyAccess = process.argv.includes('--limited-early-access')
if (limitedEarlyAccess && !earlyAccess) throw new Error('--limited-early-access requires --early-access')
const archiveBaseName = `codorq-${version}${earlyAccess ? '-early-access' : ''}`
const releaseDir = join(rootDir, 'release')
const stagingRoot = join(releaseDir, `codorq-${version}`)
const zipPath = join(releaseDir, `${archiveBaseName}.zip`)
const listingPath = join(releaseDir, `${archiveBaseName}-listing.txt`)
const checksumPath = join(releaseDir, `${archiveBaseName}.sha256`)
const manifestPath = join(releaseDir, `${archiveBaseName}-manifest.txt`)
const baselineArchive = process.env.CODORQ_RELEASE_BASELINE_ARCHIVE || null

// Reproducible archive: the same commit must yield byte-identical zips, so every staged file gets a
// fixed mtime, entries are added in sorted order, and platform extra attributes are omitted.
// SOURCE_DATE_EPOCH follows the reproducible-builds convention; the default is a constant, not "now".
const sourceDateEpoch = Number(process.env.SOURCE_DATE_EPOCH || '1700000000')

const skipBuild = process.argv.includes('--skip-build')

// The recipient contract governs what is handed to testers: the `-early-access` archive, or anything
// staged from a distributed baseline. A plain `codorq-<version>.zip` is the engineering archive and is
// not a recipient artifact, so it keeps its own manifest and is not held to the contract.
const enforceRecipientContract = earlyAccess || baselineArchive !== null

const forbiddenStartupPatterns = [
  /CODORQ_DB_ENGINE=sqlite/,
  /CODORQ_LOCAL_DEV/
]

// Approval covers the exact trailing conference paper and Contact copy in the engineering README.
const APPROVED_README_PUBLIC_REFERENCES_SHA256 = 'a87908ad89fa13b6bed1a9ce623e6269dd9ee8eea29c9daaf6fc0e07f1326289'

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: rootDir,
    stdio: 'inherit',
    env: process.env
  })
  if (result.status !== 0) {
    process.exit(result.status || 1)
  }
}

function copyEntry(entry) {
  const source = join(rootDir, entry)
  if (!existsSync(source)) {
    throw new Error(`Required release input is missing: ${entry}`)
  }
  const target = join(stagingRoot, entry)
  mkdirSync(join(target, '..'), { recursive: true })
  cpSync(source, target, {
    recursive: statSync(source).isDirectory(),
    force: true
  })
}

function stageFromBaselineArchive() {
  if (!baselineArchive) return false
  if (!existsSync(baselineArchive)) throw new Error(`Release baseline archive is missing: ${baselineArchive}`)
  const result = spawnSync('unzip', ['-q', baselineArchive, '-d', releaseDir], { cwd: rootDir, stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`Could not extract release baseline: ${baselineArchive}`)
  const roots = readdirSync(releaseDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('codorq-'))
    .map((entry) => entry.name)
  if (roots.length !== 1) throw new Error(`Release baseline must contain exactly one version root; found: ${roots.join(', ')}`)
  renameSync(join(releaseDir, roots[0]), stagingRoot)
  return true
}

function overlayBaselineReleaseSurface() {
  const report = overlayBaselineRelease({ rootDir, stagingRoot, version })
  const notes = [
    ['recipient guides carried forward from the baseline (no repository source)', report.carriedRecipientGuides],
    ['recipient guides missing', report.missingRecipientGuides],
    ['candidate skill files left out (no recipient approval)', report.skillFilesNotShipped],
    ['baseline skills no longer in the candidate', report.retiredSkills],
    ['skill links redirected to the recipient guide', report.skillLinksRedirected],
    ['skills still naming documents the archive does not carry', report.skillDocumentMentions],
    ['baseline documents still naming an earlier release', report.staleVersionMentions]
  ]
  for (const [label, items] of notes) {
    if (items.length > 0) console.warn(`Baseline overlay: ${label}: ${items.join(', ')}`)
  }
}

// The recipient archive carries executable runtime output only. Type declarations and source maps
// are source-consumer artifacts; keeping them in dist/ makes the archive both larger and contrary
// to its documented built-runtime-only boundary.
function pruneRuntimeBuildMetadata() {
  for (const root of ['dist', 'web/dist']) {
    const directory = join(stagingRoot, root)
    if (!existsSync(directory)) continue
    for (const file of walk(directory)) {
      if (file.endsWith('.d.ts') || file.endsWith('.map')) rmSync(file, { force: true })
    }
  }
}

function walk(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(fullPath, files)
    } else if (entry.isFile()) {
      files.push(fullPath)
    }
  }
  return files
}

function isProbablyText(path) {
  const textExtensions = [
    '.css',
    '.html',
    '.js',
    '.json',
    '.lock',
    '.md',
    '.mjs',
    '.sh',
    '.toml',
    '.ts',
    '.txt',
    '.xml',
    '.yml',
    '.yaml'
  ]
  return textExtensions.some((ext) => path.endsWith(ext)) || path.endsWith('.nvmrc')
}

function requirePrivateIdentifierPatterns() {
  const file = process.env.CODORQ_PRIVATE_IDENTIFIERS_FILE
  if (!file) throw new Error('Release staging requires CODORQ_PRIVATE_IDENTIFIERS_FILE: the operator-specific identifier inventory, kept outside the repository.')
  const relativeToRoot = relative(rootDir, resolve(file))
  if (!relativeToRoot.startsWith('..') && !isAbsolute(relativeToRoot)) throw new Error('CODORQ_PRIVATE_IDENTIFIERS_FILE must point outside the repository checkout.')
  const patterns = readPrivateIdentifierPatterns(file)
  if (patterns.length === 0) throw new Error('CODORQ_PRIVATE_IDENTIFIERS_FILE is empty; the release identifier inventory is mandatory.')
  return patterns
}

function assertCleanStaging() {
  const paths = walk(stagingRoot)
  const violations = []
  const runtimeScripts = new Set(collectRuntimeScripts(rootDir).files)
  for (const file of paths) {
    const rel = relative(stagingRoot, file).split('\\').join('/')
    const pathViolation = findPathViolation(rel) || (enforceRecipientContract ? findRecipientContractViolation(rel, { runtimeScripts }) : null)
    if (pathViolation) violations.push(pathViolation)
    if (isProbablyText(rel)) {
      const content = readFileSync(file, 'utf8')
      for (const pattern of forbiddenContentPatterns) {
        if (pattern.test(content)) {
          violations.push(`forbidden content marker ${pattern} in ${rel}`)
        }
      }
      const contactStart = !enforceRecipientContract && rel === 'README.md' ? content.lastIndexOf('\n\n## Contact\n\n') : -1
      const referencesStart = contactStart > 0 ? content.lastIndexOf('\n\n', contactStart - 1) : -1
      const approvedReferences = referencesStart >= 0 &&
        createHash('sha256').update(content.slice(referencesStart)).digest('hex') === APPROVED_README_PUBLIC_REFERENCES_SHA256
      const identifierScanContent = approvedReferences ? content.slice(0, referencesStart) : content
      privatePatterns.forEach((pattern, index) => {
        if (pattern.test(identifierScanContent)) violations.push(`private identifier #${index + 1} of the inventory in ${rel}`)
      })
      if (!rel.startsWith('dist/') && rel !== 'scripts/package-release.mjs') {
        for (const pattern of forbiddenStartupPatterns) {
          if (pattern.test(content)) {
            violations.push(`forbidden sqlite runtime/startup pattern ${pattern} in recipient-facing ${rel}`)
          }
        }
      }
    }
  }
  if (violations.length > 0) {
    const hint = baselineArchive ? '' : '\nThe recipient contract is defined by the last distributed archive: stage from it with CODORQ_RELEASE_BASELINE_ARCHIVE.'
    throw new Error(`Release staging failed sanitation checks:\n${violations.join('\n')}${hint}`)
  }
}

function writeArchiveQuickStart() {
  const content = `# Codorq ${version} Quick Start

This archive contains the built Codorq runtime and web cockpit (prebuilt dist/ and web/dist/; TypeScript sources are not included). This file is the authoritative install flow for the archive: do not run source-build commands such as \`npm run build:all\` — the repository README's "From a source clone" Quick Start applies to git clones only.

## Requirements

- Node.js 22.x from .nvmrc. Codorq depends on the native better-sqlite3 module, so runtime/test/build commands fail early on other Node majors.
- npm 10 or newer.
- Postgres 16+ is required for every Codorq runtime.
- tmux for terminal-backed agent panes, pane binding, title sync, and reliable wake/prompt delivery.
- WezTerm is recommended for the operator terminal UI because Codorq syncs tmux pane/tab titles there.

## Install

\`\`\`bash
unzip codorq-${version}.zip
cd codorq-${version}
npm install --omit=dev
\`\`\`

The archive does not bundle node_modules. This keeps the zip portable across macOS, Linux, and CPU architectures; npm will build/download the correct native better-sqlite3 binary for the target machine.

## Assisted Setup Prompt

If you use an AI coding agent to prepare the machine, give it this prompt after unzipping Codorq:

\`\`\`text
Set up this Codorq folder for local multi-agent use. Detect my OS and shell. Ensure Node.js 22.x from .nvmrc, npm, Postgres 16+, tmux, and preferably WezTerm are installed or tell me exactly what I still need to install. Create a local Postgres database named codorq if it does not exist, using CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" with credentials I provide or a safe local default, and CODORQ_PG_SSL=false since a self-managed local Postgres has no TLS certificate configured by default. Run npm install --omit=dev, npm run postgres:init, then start Codorq with npm run up. If native modules were installed under a different Node major, reinstall dependencies after switching to Node 22 instead of rebuilding better-sqlite3 under the wrong ABI. After the web UI opens, use the Codorq Launch/Preflight flow to check agent binaries, MCP config, auth, hooks, and skills for Codex/Claude/Antigravity. PostgreSQL is required; use SQLite only as a historical source for the explicit SQLite-to-Postgres import tool.
\`\`\`

## Start The Runtime

Replace \`user\`, \`pass\`, and \`codorq\` with your local Postgres credentials and database name. Codorq does not read \`.env\` or \`codorq.env.local\` files automatically; export these variables in your shell (or \`source\` your own file first) before running the command. \`CODORQ_PG_SSL=false\` is required here because a self-managed local Postgres (Homebrew, apt, or the Windows installer) has no TLS certificate configured by default; Codorq's own default is \`CODORQ_PG_SSL=true\` for managed/hosted Postgres, and connecting without this flag against a local install fails with "The server does not support SSL connections".

If your local Postgres uses trust authentication for your OS user (common on macOS/Homebrew), no password is required at all: drop \`:pass\` and use \`postgres://user@localhost:5432/codorq\`. Ubuntu (\`apt install postgresql\`) and the Windows installer typically require a real password even on localhost, so keep \`user:pass\` there.

macOS, Linux, and WSL:

\`\`\`bash
CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" CODORQ_PG_SSL=false npm run up
\`\`\`

Windows PowerShell:

\`\`\`powershell
$env:CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq"
$env:CODORQ_PG_SSL="false"
npm run up
\`\`\`

## Minimal Postgres Setup

Codorq needs a Postgres database for serious multi-agent/operator use. Example local setup:

macOS with Homebrew:

\`\`\`bash
brew install postgresql@16
brew services start postgresql@16
createdb codorq
\`\`\`

Ubuntu or WSL:

\`\`\`bash
sudo apt update
sudo apt install postgresql postgresql-contrib
sudo service postgresql start
sudo -u postgres createdb codorq
\`\`\`

Windows:

1. Install PostgreSQL 16 from the official installer.
2. Create a database named \`codorq\` with pgAdmin or \`psql\`.
3. Use your Windows Postgres username/password in \`CODORQ_PG_URL\`.

If Postgres is already installed and running, Codorq can create the database and apply migrations. This also needs \`CODORQ_PG_SSL=false\` against a self-managed local Postgres, for the same reason as above:

macOS, Linux, and WSL:

\`\`\`bash
CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq" CODORQ_PG_SSL=false npm run postgres:init
\`\`\`

Windows PowerShell:

\`\`\`powershell
$env:CODORQ_PG_URL="postgres://user:pass@localhost:5432/codorq"
$env:CODORQ_PG_SSL="false"
npm run postgres:init
\`\`\`

Open the operator cockpit:

\`\`\`text
http://127.0.0.1:4173/app
\`\`\`

Default endpoints:

- MCP HTTP: http://127.0.0.1:8787/mcp
- Health: http://127.0.0.1:8787/health
- Web UI: http://127.0.0.1:4173/app
- Channel socket: \${CODORQ_DIR:-$HOME/.codorq}/codorq-channel.sock

For side-by-side runtimes, isolate ports and socket:

\`\`\`bash
CODORQ_CHANNEL_SOCKET=/tmp/codorq-dev.sock npm run up -- --mcp-port 8788 --web-port 4174 --socket /tmp/codorq-dev.sock
\`\`\`

On Windows, prefer WSL 2 for full operator sessions. Native Windows channel smoke tests should use a named pipe:

\`\`\`powershell
$env:CODORQ_CHANNEL_SOCKET='\\\\.\\pipe\\codorq'
npm run up -- --socket '\\\\.\\pipe\\codorq'
\`\`\`

## First Workspace

For a manual Codex launch, open a tmux pane in the project directory and run:

\`\`\`bash
codex --no-daemon
\`\`\`

Use this for every manual Codex pane, including the first. Managed launches add the flag automatically. Codorq's shared \`npm run up\` runtime is separate from the Codex daemon; the flag alone does not prove pane ownership or fix Computer Use/MCP binding. See [Codex daemon guidance](docs/user/CONFIGURATION.md#codex-notify-and-the-shared-app-server-daemon) and the [first-agent launch guide](docs/user/USER_MANUAL.md#first-agent-launch), then follow the verified identity/check-in flow.

Agent roles: for Claude Code, set them on the launch command, for example:

\`\`\`bash
CODORQ_AGENT_ROLES=lead,dev claude
CODORQ_AGENT_ROLES=dev,reviewer,qa claude
\`\`\`

The prefix applies to that one launch; \`export CODORQ_AGENT_ROLES=...\` applies to every later launch from the same shell. The SessionStart hook registers with exactly that set, and when it reclaims the pane's existing identity the set replaces the stored roles instead of adding to them. For Codex, name the roles in the first check-in instead, for example \`c as dev,reviewer\`; Codex reads \`CODORQ_AGENT_ROLES\` only through its notify path, together with \`CODORQ_WORKSPACE_ID\` (see [Codex daemon guidance](docs/user/CONFIGURATION.md#codex-notify-and-the-shared-app-server-daemon)). Roles never prove identity: \`lead\` does not claim the workspace lead (that still takes \`workspace_claim_lead\`) and does not let a pane take over another agent's identity or session.

After the runtime is running, create a workspace from the web cockpit:

1. Open Workspaces.
2. Create a workspace with a stable id, title, and local project path.
3. Open the workspace cockpit.
4. Configure agent MCP clients to use http://127.0.0.1:8787/mcp.
5. Register agents from their terminal sessions and start work from Codorq tasks.

Use the UI Launch/Preflight flows after the runtime is running to check agent binaries, MCP visibility, auth, hooks, and bundled Codorq skills. Preflight does not install OS-level prerequisites such as Postgres, Node, tmux, or WezTerm.

## Planned Maintenance and Restart

Before a deliberate runtime, tmux, terminal, or machine restart, follow the complete
[Planned Maintenance Or Machine Restart](docs/user/USER_MANUAL.md#planned-maintenance-or-machine-restart)
runbook. In short: pause or drain routing, checkpoint every required agent, exit agent CLIs, stop
the runtime last, start it first after boot, rebind the exact lead and worker identities from their
own panes, verify the roster and task assignments, and only then resume routing. Do not run \`c\` or
unlinked \`agent_register\` blindly in every restored pane.

For model, role, pane, session, quota, restart, backup, and approval changes, see the
[Operator Lifecycle And Recovery](docs/user/USER_MANUAL.md#operator-lifecycle-and-recovery) table.

## Memory Status

Codorq memory currently works for durable lessons, preferences, status notes, searchable memory, checkpoints, and task/workspace continuity through tasks, living briefs, findings, QA results, and channels. Semantic search is optional and requires provider configuration plus backfill. Distillation and curated long-term memory are not fully automatic in this zip; treat them as experimental/operator-reviewed workflows.

See docs/user/MEMORY_STATUS.md for the full current status.

## Product Presentation Suite

Open \`${PRESENTATION_SUITE_ENTRY}\` for the product presentation and the technical, architecture,
memory, lifecycle and continuity deep dives. The suite is a dated snapshot: ${PRESENTATION_SNAPSHOT_LABEL},
${PRESENTATION_SNAPSHOT_COMMIT}. Its metrics and feature boundaries describe that repository state rather
than the runtime you are about to start.

## Runtime Requirement

PostgreSQL 16+ is required for every Codorq runtime, including a single-machine installation. SQLite is not a runtime fallback; it is retained only for isolated automated tests and for reading a historical database with the SQLite-to-Postgres import command.
`
  writeFileSync(join(stagingRoot, 'QUICK_START.md'), content, 'utf8')
}

/**
 * The recipient-facing contents guide, derived from the manifest rather than written beside it.
 * A hand-maintained list said MEMORY_STATUS.md was the only shipped document long after the archive
 * carried the whole approved set, so the package contradicted itself in the one file a recipient
 * reads to find out what they were given (finding 84484bbc). Generating it from the same list the
 * stager copies is what stops that recurring; the assertion below is the belt to that braces.
 */
function describeShippedDocumentation() {
  const shipped = [...allowedEntries, ...optionalEntries.filter((entry) => existsSync(join(stagingRoot, entry)))]
  const groups = new Map()
  for (const entry of shipped) {
    if (!entry.startsWith('docs/')) continue
    const dir = entry.slice(0, entry.lastIndexOf('/'))
    const name = entry.slice(entry.lastIndexOf('/') + 1)
    const group = groups.get(dir)
    if (group) group.push(name)
    else groups.set(dir, [name])
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([dir, names]) => `- ${dir}/: ${names.sort().join(', ')}`)
}

function writeStartHere() {
  // Copied byte-for-byte from docs/release/ rather than regenerated: the archive root is the only
  // place a recipient looks, and a second rendering of the same instructions is how two versions
  // of an upgrade sequence start to disagree. The artifact test asserts the copies stay identical.
  for (const name of ['START_HERE.md', 'START_HERE.html', 'RELEASE_NOTES.md', 'RELEASE_HISTORY.md']) {
    const source = readFileSync(join(rootDir, 'docs', 'release', name), 'utf8')
    const staged = name === 'START_HERE.html' ? source.replaceAll('href="../user/', 'href="docs/user/') : source
    writeFileSync(join(stagingRoot, name), staged, 'utf8')
  }
}

function writeChecksum() {
  // Every recipient gets the same bytes; the checksum is what lets them say so. Written beside the
  // zip, not inside it, because a file cannot contain its own digest.
  const result = spawnSync('shasum', ['-a', '256', `${archiveBaseName}.zip`], {
    cwd: releaseDir,
    encoding: 'utf8'
  })
  if (result.status !== 0) {
    process.exit(result.status || 1)
  }
  writeFileSync(`${zipPath}.sha256`, result.stdout, 'utf8')
}

function writePackageReadme() {
  const content = `Codorq ${version} release archive

Contents:
- dist/: built backend CLI/runtime
- web/dist/: built operator cockpit frontend
- scripts/: curated runtime hook/helper scripts
- templates/skills/: installable Codorq agent skills
- README.md, QUICK_START.md, CHANGELOG.md, SECURITY.md, CONTRIBUTING.md, LICENSE
- START_HERE.md and START_HERE.html: the archive entry document; its first choice is
  first installation versus upgrade from an earlier internal package
- QUICK_START.md: install flow for this package and the shortest path to a first task handoff
- RELEASE_NOTES.md: delta from the previous internal package, action required by existing
  users, and the known limitations of this build
- RELEASE_HISTORY.md: every internal package so far, newest first, with source, archive and
  checksum identity, validation evidence, and the limitations recorded at the time
- docs/user/MEMORY_STATUS.md: current memory feature status
- docs/memory/MEMORY_LOOP.md: manual memory-loop workflow and validation limits
- ${PRESENTATION_SUITE_ENTRY}: entry point of the Codorq Product Presentation Suite
  (${PRESENTATION_SNAPSHOT_LABEL}, ${PRESENTATION_SNAPSHOT_COMMIT}). It is a dated product snapshot of the
  repository, not a description of your running installation. Open it directly from the extracted
  archive; no web server is required.
- package.json and package-lock.json for production dependency install

Documentation:
${describeShippedDocumentation().join('\n')}

Every relative link in README.md and QUICK_START.md resolves inside this archive; packaging fails if one does not.

Not in this archive:
- The OTS 2026 talk. It is a separate, optional, self-contained HTML attachment published alongside the release, never part of the product ZIP.
- Sources and tests, internal development notes, reviews, plans and research other than the dated model catalog listed above, conference and branding assets, diagnostics, runtime data and databases, logs, raw conversations, worktrees, caches, scratch files, and machine-specific paths.
`
  writeFileSync(join(stagingRoot, 'RELEASE_CONTENTS.txt'), content, 'utf8')
}

function stagedFilesSorted() {
  return walk(stagingRoot)
    .map((file) => relative(stagingRoot, file).split('\\').join('/'))
    .sort()
}

function normalizeStagingTimestamps() {
  const stamp = new Date(sourceDateEpoch * 1000)
  const dirs = new Set([stagingRoot])
  for (const file of walk(stagingRoot)) {
    utimesSync(file, stamp, stamp)
    let dir = join(file, '..')
    while (dir.startsWith(stagingRoot)) {
      dirs.add(dir)
      dir = join(dir, '..')
    }
  }
  for (const dir of dirs) utimesSync(dir, stamp, stamp)
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * Every shipped document must be named in the contents guide. Cheap, and it fails the build rather
 * than letting the guide and the archive drift apart again.
 */
function assertReleaseContentsDescribesArchive() {
  const guide = readFileSync(join(stagingRoot, 'RELEASE_CONTENTS.txt'), 'utf8')
  const missing = []
  for (const file of walk(join(stagingRoot, 'docs'))) {
    const rel = relative(stagingRoot, file).split('\\').join('/')
    const dir = rel.slice(0, rel.lastIndexOf('/'))
    const name = rel.slice(rel.lastIndexOf('/') + 1)
    if (!guide.includes(`${dir}/`) || !guide.includes(name)) missing.push(rel)
  }
  if (!/OTS 2026 talk/.test(guide)) missing.push('a statement that the OTS talk is a separate attachment')
  if (missing.length > 0) {
    throw new Error(`RELEASE_CONTENTS.txt does not describe the archive it ships with:\n${missing.join('\n')}`)
  }
}

/**
 * Points a shipped document at a shipped target. Applied to the staged copy only: the repository
 * README should keep linking to the full design document, while an archive recipient must not be
 * sent to a file the archive does not carry.
 */
function applyStagedLinkRewrites() {
  for (const rewrite of stagedLinkRewrites) {
    const path = join(stagingRoot, rewrite.file)
    if (!existsSync(path)) continue
    const before = readFileSync(path, 'utf8')
    const after = rewriteRelativeLink(before, rewrite.from, rewrite.to)
    if (after !== before) writeFileSync(path, after)
  }
  for (const entry of sourceOnlyLinks) {
    const path = join(stagingRoot, entry.file)
    if (!existsSync(path)) continue
    let text = readFileSync(path, 'utf8')
    for (const target of entry.targets) {
      const sourcePath = relative(rootDir, join(rootDir, entry.file, '..', target)).split('\\').join('/')
      const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      text = text.replace(new RegExp(`\\[([^\\]]+)\\]\\(${escaped}(?:#[^)]*)?\\)`, 'g'), `$1 (\`${sourcePath}\`, source checkout only)`)
    }
    writeFileSync(path, text)
  }
}

/**
 * Recipient-facing documents must not instruct `npm run dev -- <command>`: the archive has no
 * sources, so the command fails, while the same command works as `node dist/index.js <command>`.
 * Only commands the built CLI exposes are rewritten; anything else left behind fails the build so a
 * new source-only instruction cannot ship unnoticed.
 */
function applyStagedCommandRewrites() {
  const pattern = new RegExp(`npm run dev -- (${packagedCliCommands.join('|')})\\b`, 'g')
  const leftovers = []
  for (const file of walk(stagingRoot)) {
    const rel = relative(stagingRoot, file).split('\\').join('/')
    if (!isRecipientInstructionDocument(rel)) continue
    const before = readFileSync(file, 'utf8')
    let after = before.replace(pattern, 'node dist/index.js $1').split('npm run dev -- <command>').join('node dist/index.js <command>')
    for (const rewrite of stagedTextRewrites) {
      if (rewrite.file === rel) after = after.split(rewrite.from).join(rewrite.to)
    }
    if (after !== before) writeFileSync(file, after)
    const remaining = after.match(/npm run dev -- \S+/g)
    if (remaining) leftovers.push(`${rel}: ${[...new Set(remaining)].join(', ')}`)
  }
  if (leftovers.length > 0) {
    throw new Error(`Recipient-facing documents still instruct source-only commands:\n${leftovers.join('\n')}`)
  }
}

/**
 * Every relative link in the entry documents must resolve inside the archive. A recipient's first
 * action is to follow a README link, and until now those pointed at documentation the archive did
 * not contain at all (audit finding D1). A dead link here fails the build rather than shipping.
 */
function assertInternalLinksResolve() {
  const broken = []
  for (const path of walk(stagingRoot)) {
    const file = relative(stagingRoot, path).split('\\').join('/')
    if (!isLinkCheckedDocument(file)) continue
    for (const target of extractRelativeLinks(readFileSync(path, 'utf8'))) {
      // Markdown text that merely contains "](" is not a link target; a target is a path.
      if (!/^[\w./-]+$/.test(target) || /^[./]+$/.test(target)) continue
      const resolved = target.startsWith('/') ? join(stagingRoot, target.slice(1)) : join(stagingRoot, file, '..', target)
      if (!existsSync(resolved)) broken.push(`${file} -> ${target}`)
    }
  }
  if (broken.length > 0) {
    throw new Error(`Release staging has links that do not resolve inside the archive:\n${broken.join('\n')}`)
  }
}

function assertRecipientReleaseDocs() {
  const files = ['RELEASE_NOTES.md', 'RELEASE_HISTORY.md']
  const violations = []
  for (const file of files) {
    const content = readFileSync(join(stagingRoot, file), 'utf8')
    if (/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i.test(content)) violations.push(`${file}: internal task identifier`)
    if (/\b(?:task|tasks)\b[^\n]{0,80}\b[0-9a-f]{8}\b/i.test(content)) violations.push(`${file}: internal task reference`)
    if (/START_HERE\.md\b/.test(content)) violations.push(`${file}: references unshipped START_HERE.md`)
    for (const target of extractRelativeLinks(content)) {
      const resolved = target.startsWith('/') ? join(stagingRoot, target.slice(1)) : join(stagingRoot, file, '..', target)
      if (!existsSync(resolved)) violations.push(`${file}: unresolved recipient link ${target}`)
    }
  }
  if (violations.length > 0) throw new Error(`Recipient release documentation failed sanitation:\n${violations.join('\n')}`)
}

function createZip() {
  rmSync(zipPath, { force: true })
  const entries = stagedFilesSorted().map((rel) => `codorq-${version}/${rel}`).join('\n') + '\n'
  const result = spawnSync('zip', ['-X', '-q', zipPath, '-@'], {
    cwd: releaseDir,
    input: entries,
    stdio: ['pipe', 'inherit', 'inherit']
  })
  if (result.status !== 0) {
    process.exit(result.status || 1)
  }
}

function writeAttestation() {
  const manifest = stagedFilesSorted()
    .map((rel) => `${sha256File(join(stagingRoot, rel))}  ${rel}`)
    .join('\n') + '\n'
  writeFileSync(manifestPath, manifest, 'utf8')
  writeFileSync(checksumPath, `${sha256File(zipPath)}  ${archiveBaseName}.zip\n`, 'utf8')
}

function writeListing() {
  const result = spawnSync('unzip', ['-l', zipPath], {
    cwd: releaseDir,
    encoding: 'utf8'
  })
  if (result.status !== 0) {
    process.exit(result.status || 1)
  }
  writeFileSync(listingPath, result.stdout, 'utf8')
}

if (!skipBuild) {
  run('npm', ['run', 'build:all'])
}

// Recipient packaging cannot bypass family onboarding through --skip-build.
if (enforceRecipientContract && !limitedEarlyAccess) run('npm', ['run', 'check:deployment'])
if (limitedEarlyAccess) console.warn('Limited early access: installed-client qualification is UNVERIFIED; validate the extracted package separately.')

const privatePatterns = requirePrivateIdentifierPatterns()
rmSync(stagingRoot, { recursive: true, force: true })
mkdirSync(releaseDir, { recursive: true })
const usingBaselineArchive = stageFromBaselineArchive()
if (usingBaselineArchive) {
  overlayBaselineReleaseSurface()
} else {
  mkdirSync(stagingRoot, { recursive: true })
  for (const entry of allowedEntries) copyEntry(entry)
  for (const entry of optionalEntries) {
    if (existsSync(join(rootDir, entry))) copyEntry(entry)
    else console.warn(`Optional release input not present, skipping: ${entry}`)
  }
}
pruneRuntimeBuildMetadata()
if (usingBaselineArchive) writeContentsGuide(stagingRoot)
if (!usingBaselineArchive) {
  writeArchiveQuickStart()
  writeStartHere()
  buildPresentationSuite({ rootDir, stagingRoot })
  writePackageReadme()
  applyStagedLinkRewrites()
  applyStagedCommandRewrites()
}
if (!enforceRecipientContract) {
  console.warn(`Engineering archive: ${archiveBaseName}.zip is not held to the recipient contract and is not a recipient artifact. Use --early-access with CODORQ_RELEASE_BASELINE_ARCHIVE for the recipient package.`)
}
assertCleanStaging()
assertInternalLinksResolve()
if (limitedEarlyAccess) {
  const notes = join(stagingRoot, 'RELEASE_NOTES.md')
  writeFileSync(notes, readFileSync(notes, 'utf8') + '\n## Limited early-access qualification\n\nFresh registration and warm-resume onboarding for Codex, Claude, Antigravity and OpenCode are unverified on this exact build. This package does not certify these client integrations. Package creation alone does not establish successful installation, startup or UI checks; consult the accompanying validation record before use.\n\nFor current known limitations, read the release notes above and the accompanying qualification record.\n', 'utf8')
}
assertRecipientReleaseDocs()
if (!usingBaselineArchive) assertReleaseContentsDescribesArchive()
normalizeStagingTimestamps()
createZip()
writeChecksum()
writeListing()
writeAttestation()

console.log(`Created ${relative(rootDir, zipPath)}`)
console.log(`Wrote ${relative(rootDir, listingPath)}`)
console.log(`Wrote ${relative(rootDir, manifestPath)}`)
console.log(`Wrote ${relative(rootDir, checksumPath)} (${readFileSync(checksumPath, 'utf8').trim()})`)
