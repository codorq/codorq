#!/usr/bin/env node
// Assembles the standalone internal handoff: the immutable release archive plus the documents a
// recipient reads before extracting it.
//
// Deliberately not in scripts/lib and not listed in the release manifest, so this file never ships
// inside the archive it packages. Anything that lands in the archive changes the digest this script
// is trying to publish, which is the loop that makes a release checksum untrustworthy.
//
// The identity block lives here rather than in docs/release/RELEASE_HISTORY.md for the same reason:
// a document that quotes the digest of an archive containing that document cannot be written. The
// archive carries the history with everything that is knowable from inside it; the handoff carries
// the exact commit, size and digest, which are only knowable from outside.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const rootDir = process.cwd()
const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'))
const version = pkg.version || '0.0.0'

const releaseDir = join(rootDir, 'release')
const archiveName = `codorq-${version}.zip`
const listingName = `codorq-${version}-listing.txt`
const archivePath = join(releaseDir, archiveName)
const stagingRoot = join(releaseDir, `codorq-${version}`)
const handoffName = `codorq-${version}-internal-handoff`
const handoffDir = join(releaseDir, handoffName)
const handoffZip = join(releaseDir, `${handoffName}.zip`)

// Same reproducible-builds constant the archive stager uses, so both zips are stable across rebuilds.
const sourceDateEpoch = Number(process.env.SOURCE_DATE_EPOCH || '1700000000')

function git(...args) {
  const result = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function walk(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, files)
    else if (entry.isFile()) files.push(full)
  }
  return files
}

/**
 * A handoff that names a commit must be built from that commit and nothing else. A dirty tree would
 * publish a digest for bytes that exist on one machine only, which is worse than no digest at all.
 */
function assertCleanTree() {
  const dirty = git('status', '--porcelain')
  if (dirty && !process.argv.includes('--allow-dirty')) {
    throw new Error(`Refusing to cut a handoff from a dirty tree:\n${dirty}\nCommit first, or pass --allow-dirty for a dry run.`)
  }
  return dirty === ''
}

function requireInputs() {
  for (const path of [archivePath, join(releaseDir, listingName), join(stagingRoot, 'QUICK_START.md')]) {
    if (!existsSync(path)) {
      throw new Error(`Missing release input: ${relative(rootDir, path)}. Run "npm run package" first.`)
    }
  }
}

function buildIdentity(clean) {
  const commit = git('rev-parse', 'HEAD')
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
  // The commit date, not the wall clock: two builds of the same commit must produce the same bytes.
  const commitDate = git('show', '-s', '--format=%cI', 'HEAD')
  return {
    commit,
    branch,
    commitDate,
    clean,
    archiveBytes: statSync(archivePath).size,
    archiveSha256: sha256File(archivePath)
  }
}

function writeInternalReleaseNotes(identity) {
  const releaseNotes = readFileSync(join(rootDir, 'docs', 'release', 'RELEASE_NOTES.md'), 'utf8').trim()
  const history = readFileSync(join(rootDir, 'docs', 'release', 'RELEASE_HISTORY.md'), 'utf8').trim()
  // Results are computed after the commit they describe, so they cannot live inside the archive.
  // The handoff is the one place that can carry them; pass --validation <file> to include them.
  const validationArg = process.argv.indexOf('--validation')
  const validation = validationArg >= 0 && process.argv[validationArg + 1]
    ? readFileSync(process.argv[validationArg + 1], 'utf8').trim()
    : null
  // The history document opens with its own H1; inside this combined file it is a section.
  const historyBody = history.replace(/^#\s+.*\n/, '').trim()

  const content = `# Codorq ${version} internal release notes

This document is the handoff-level record for the internal Codorq ${version} package. It carries the
exact identity of the artifact you were given, the delta from the previous internal package, and the
full internal release history in newest-first order.

## Artifact identity

| Field | Value |
| --- | --- |
| Version | \`${version}\` |
| Archive | \`${archiveName}\` |
| Archive size | ${identity.archiveBytes} bytes |
| Archive SHA-256 | \`${identity.archiveSha256}\` |
| Source commit | \`${identity.commit}\` |
| Source branch | \`${identity.branch}\` |
| Source commit date | ${identity.commitDate} |
| Working tree at build | ${identity.clean ? 'clean' : 'DIRTY — this build is not reproducible'} |

Verify the archive before extracting it:

\`\`\`bash
shasum -a 256 -c SHA256SUMS
\`\`\`

\`SHA256SUMS\` covers every file in this handoff directory, including the archive itself. The archive
is reproducible: building \`${archiveName}\` twice from commit \`${identity.commit.slice(0, 12)}\` yields
byte-identical output, so the digest above is a property of the source commit rather than of one
machine.

The archive also carries \`RELEASE_HISTORY.md\` internally. That copy omits this build's own digest,
because a file cannot contain the checksum of an archive that contains it; the digest above is the
authoritative one.

## Contents of this handoff

| File | What it is |
| --- | --- |
| \`START_HERE.md\` / \`START_HERE.html\` | The entry document. Its first choice is first installation versus upgrade. |
| \`QUICK_START.md\` | The install flow for this package and the shortest path to a first durable task handoff. |
| \`INTERNAL_RELEASE_NOTES.md\` | This document. |
| \`${listingName}\` | Full content listing of the archive, so the archive can be inspected before extraction. |
| \`SHA256SUMS\` | Digests for every file here. |
| \`${archiveName}\` | The immutable Codorq ${version} archive. |

---

${validation ? `# Validation of this build\n\n${validation}\n\n---\n\n` : ''}${releaseNotes}

---

# Internal release history

${historyBody}
`
  writeFileSync(join(handoffDir, 'INTERNAL_RELEASE_NOTES.md'), content, 'utf8')
}

function writeChecksums() {
  const lines = walk(handoffDir)
    .map((file) => relative(handoffDir, file).split('\\').join('/'))
    .filter((rel) => rel !== 'SHA256SUMS')
    .sort()
    .map((rel) => `${sha256File(join(handoffDir, rel))}  ${rel}`)
  writeFileSync(join(handoffDir, 'SHA256SUMS'), lines.join('\n') + '\n', 'utf8')
}

function normalizeTimestamps() {
  const stamp = new Date(sourceDateEpoch * 1000)
  const dirs = new Set([handoffDir])
  for (const file of walk(handoffDir)) {
    utimesSync(file, stamp, stamp)
    let dir = join(file, '..')
    while (dir.startsWith(handoffDir)) {
      dirs.add(dir)
      dir = join(dir, '..')
    }
  }
  for (const dir of dirs) utimesSync(dir, stamp, stamp)
}

function createHandoffZip() {
  rmSync(handoffZip, { force: true })
  const entries = walk(handoffDir)
    .map((file) => relative(handoffDir, file).split('\\').join('/'))
    .sort()
    .map((rel) => `${handoffName}/${rel}`)
    .join('\n') + '\n'
  const result = spawnSync('zip', ['-X', '-q', handoffZip, '-@'], {
    cwd: releaseDir,
    input: entries,
    stdio: ['pipe', 'inherit', 'inherit']
  })
  if (result.status !== 0) process.exit(result.status || 1)
}

/** Every item AC2 names must actually be in the directory, or the handoff is incomplete. */
function assertHandoffComplete() {
  const required = [
    'START_HERE.md',
    'START_HERE.html',
    'QUICK_START.md',
    'INTERNAL_RELEASE_NOTES.md',
    'SHA256SUMS',
    listingName,
    archiveName
  ]
  const missing = required.filter((name) => !existsSync(join(handoffDir, name)))
  if (missing.length > 0) {
    throw new Error(`Handoff directory is missing required entries:\n${missing.join('\n')}`)
  }
}

const clean = assertCleanTree()
requireInputs()
const identity = buildIdentity(clean)

rmSync(handoffDir, { recursive: true, force: true })
mkdirSync(handoffDir, { recursive: true })

cpSync(archivePath, join(handoffDir, archiveName))
cpSync(join(releaseDir, listingName), join(handoffDir, listingName))
cpSync(join(stagingRoot, 'QUICK_START.md'), join(handoffDir, 'QUICK_START.md'))
for (const name of ['START_HERE.md', 'START_HERE.html']) {
  cpSync(join(rootDir, 'docs', 'release', name), join(handoffDir, name))
}
writeInternalReleaseNotes(identity)
writeChecksums()
assertHandoffComplete()
normalizeTimestamps()
createHandoffZip()

console.log(`Created ${relative(rootDir, handoffDir)}/`)
console.log(`Created ${relative(rootDir, handoffZip)}`)
console.log(`Archive SHA-256 ${identity.archiveSha256}`)
console.log(`Handoff SHA-256 ${sha256File(handoffZip)}`)
console.log(`Source commit   ${identity.commit} (${identity.branch})`)
