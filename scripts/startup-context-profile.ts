#!/usr/bin/env node
// Reproducible attribution of a Claude session's fixed startup context.
//
//   npm run context:profile -- --artifact-receipt <build-artifacts.json> --onboarding-report <report.json> [--transcript <path>] [--role worker|lead|reviewer|qa] [--compare-legacy] [--json]
//
// With --transcript, the first request's input tokens are read from the transcript and the report
// includes the unattributed remainder. Without it, only component attribution is reported.
//
// The report ends with the effective MCP exposure of this directory, resolved from the host config
// rather than by spawning a client: `claude mcp list` health-checks every server over the network.
//
// The MCP manifest is measured from the selected profile by driving the existing stdio server
// with initialize + tools/list. Child environment and storage are isolated; raw process receipts
// are retained under .evidence/startup-context-profile instead of being recursively deleted.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildStartupContextProfile,
  formatStartupContextProfile,
  parseFirstRequestBaselineTokens,
  parseInjectedStartupComponents,
  parseLoadedSkillComponents,
  parseOpeningCheckInToolCost,
  type StartupComponentInput
} from '../src/core/startup-context-profile.js'
import {
  findUnexpectedlyActive,
  formatMcpExposure,
  resolveMcpExposure,
  type ClaudeHostConfig,
  type McpJsonSource
} from '../src/core/mcp-exposure.js'
import { parseToolProfileId, type ToolProfileId } from '../src/mcp/tool-profiles.js'

// Servers the operator scoped away or stashed. Their manifests must not be in a fresh session's
// baseline in this repository; each one that comes back is a silent per-session tax.
const MUST_BE_ABSENT = ['accesslint', 'figma', 'figma-remote-mcp', 'serena']

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(__dirname, '..')

function readFlag(name: string): string | undefined {
  const idx = process.argv.indexOf(name)
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined
}

function bytesOf(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

// The installed copies under ~/.claude are what a session loads. templates/skills/* is the source
// of truth for what we ship, but measuring it would report a number no session ever pays.
function skillBytes(name: string): number {
  return bytesOf(join(homedir(), '.claude', 'skills', name, 'SKILL.md'))
}

// Resolved, not hardcoded: a fixed list silently under-reports on any layout other than the one it
// was written against. Claude loads every rules file, plus a CLAUDE.md / CLAUDE.local.md at each
// level from the repository up to the home directory.
function resolveGuidanceFiles(): string[] {
  const files: string[] = []
  const rulesDir = join(homedir(), '.claude', 'rules')
  try {
    for (const entry of readdirSync(rulesDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) files.push(join(rulesDir, entry.name))
    }
  } catch {
    // no rules directory on this layout
  }
  files.push(join(homedir(), '.claude', 'CLAUDE.md'))

  const home = homedir()
  let dir = repoRoot
  while (true) {
    files.push(join(dir, 'CLAUDE.md'), join(dir, 'CLAUDE.local.md'))
    if (dir === home) break
    const parent = dirname(dir)
    if (parent === dir || !dir.startsWith(home)) break
    dir = parent
  }

  return files.filter((path, index) => files.indexOf(path) === index && bytesOf(path) > 0)
}

interface McpManifestMeasurement {
  profile: ToolProfileId
  tools: number
  bytes: number
  approxTokens: number
  toolNames: string[]
  argv: string[]
  sourceScript: { path: string; sha256: string }
  artifact: { path: string; sha256: string }
  sourceCommit: string
  buildArtifacts: { path: string; sha256: string }
  onboardingReport: { path: string; sha256: string }
  artifactClosure: { root: string; sha256: string; files: number }
  node: { executable: string; version: string }
  runDirectory: string
  stdoutPath: string
  stderrPath: string
  exitCode: number | null
  signal: NodeJS.Signals | null
}

interface BuildArtifactsReceipt {
  artifacts: Record<string, string>
}

interface OnboardingBuildReport {
  sourceCommit: string
  buildSha256: string
}

interface BuildProvenance {
  sourceCommit: string
  buildArtifactsPath: string
  buildArtifactsSha256: string
  onboardingReportPath: string
  onboardingReportSha256: string
  artifactRoot: string
  artifactClosureSha256: string
  artifactFiles: number
  entrypointSha256: string
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function currentSourceCommit(): string {
  let commit: string
  let status: string
  try {
    commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()
    status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
      cwd: repoRoot,
      encoding: 'utf8'
    }).trim()
  } catch (error) {
    throw new Error(`source revision cannot be verified: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!/^[0-9a-f]{40}$/i.test(commit) || status.length > 0) {
    throw new Error('source revision cannot be verified; use a clean Git worktree at a full commit SHA')
  }
  return commit
}

function artifactFilesUnder(root: string): { path: string; sha256: string }[] {
  const files: { path: string; sha256: string }[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(path)
      } else if (entry.isFile()) {
        files.push({ path: relative(root, path).split(sep).join('/'), sha256: sha256(readFileSync(path)) })
      } else {
        throw new Error(`artifact closure contains a non-regular file: ${relative(root, path)}`)
      }
    }
  }
  walk(root)
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

function buildProvenance(receiptArgument: string | undefined, reportArgument: string | undefined): BuildProvenance {
  if (!receiptArgument || !reportArgument) {
    throw new Error('source-matched build evidence unavailable; pass --artifact-receipt and --onboarding-report')
  }
  const buildArtifactsPath = resolve(repoRoot, receiptArgument)
  const onboardingReportPath = resolve(repoRoot, reportArgument)
  if (!existsSync(buildArtifactsPath) || !existsSync(onboardingReportPath)) {
    throw new Error('source-matched build evidence unavailable; both supplied files must exist')
  }

  let receipt: BuildArtifactsReceipt
  let report: OnboardingBuildReport
  const receiptBytes = readFileSync(buildArtifactsPath)
  const reportBytes = readFileSync(onboardingReportPath)
  try {
    receipt = JSON.parse(receiptBytes.toString('utf8')) as BuildArtifactsReceipt
  } catch {
    throw new Error(`build artifact manifest is not valid JSON: ${buildArtifactsPath}`)
  }
  try {
    report = JSON.parse(reportBytes.toString('utf8')) as OnboardingBuildReport
  } catch {
    throw new Error(`onboarding build report is not valid JSON: ${onboardingReportPath}`)
  }
  if (!receipt?.artifacts || typeof receipt.artifacts !== 'object' || Array.isArray(receipt.artifacts)) {
    throw new Error(`build artifact manifest has an invalid artifacts map: ${buildArtifactsPath}`)
  }
  if (!/^[0-9a-f]{40}$/i.test(report?.sourceCommit || '') || !/^[0-9a-f]{64}$/i.test(report?.buildSha256 || '')) {
    throw new Error(`onboarding build report lacks a full sourceCommit or buildSha256: ${onboardingReportPath}`)
  }

  const sourceCommit = currentSourceCommit()
  if (report.sourceCommit !== sourceCommit) {
    throw new Error(`onboarding report sourceCommit ${report.sourceCommit} does not match clean HEAD ${sourceCommit}`)
  }

  const manifestFiles = Object.entries(receipt.artifacts)
    .map(([path, hash]) => {
      if (
        !path || path.includes('\\') || path.startsWith('/') || path.split('/').some((part) => part === '' || part === '.' || part === '..') ||
        !/^[0-9a-f]{64}$/i.test(hash)
      ) {
        throw new Error(`build artifact manifest contains an invalid artifact entry: ${path}`)
      }
      return { path, sha256: hash.toLowerCase() }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
  const expectedFiles = manifestFiles
    .filter((file) => file.path.startsWith('dist/'))
    .map((file) => ({ path: file.path.slice('dist/'.length), sha256: file.sha256 }))
  if (!expectedFiles.some((file) => file.path === 'index.js')) {
    throw new Error('build artifact manifest must include dist/index.js')
  }

  for (const file of manifestFiles) {
    const artifactPath = join(repoRoot, ...file.path.split('/'))
    if (
      !existsSync(artifactPath) ||
      !statSync(artifactPath).isFile() ||
      sha256(readFileSync(artifactPath)) !== file.sha256
    ) {
      throw new Error(`build artifact manifest hash does not match ${file.path}`)
    }
  }

  const artifactRoot = join(repoRoot, 'dist')
  const actualFiles = artifactFilesUnder(artifactRoot)
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
    throw new Error(`build artifact manifest does not match the complete dist closure under ${artifactRoot}`)
  }
  const entrypointSha256 = actualFiles.find((file) => file.path === 'index.js')!.sha256
  if (entrypointSha256 !== report.buildSha256) {
    throw new Error('onboarding report buildSha256 does not match dist/index.js in the artifact manifest')
  }
  const artifactClosureSha256 = sha256(actualFiles.map((file) => `${file.path}\0${file.sha256}\n`).join(''))
  return {
    sourceCommit,
    buildArtifactsPath,
    buildArtifactsSha256: sha256(receiptBytes),
    onboardingReportPath,
    onboardingReportSha256: sha256(reportBytes),
    artifactRoot,
    artifactClosureSha256,
    artifactFiles: actualFiles.length,
    entrypointSha256
  }
}

function assertBuildProvenanceUnchanged(provenance: BuildProvenance): void {
  if (currentSourceCommit() !== provenance.sourceCommit) {
    throw new Error('source commit changed during MCP profile measurement')
  }
  if (
    !existsSync(provenance.buildArtifactsPath) ||
    sha256(readFileSync(provenance.buildArtifactsPath)) !== provenance.buildArtifactsSha256 ||
    !existsSync(provenance.onboardingReportPath) ||
    sha256(readFileSync(provenance.onboardingReportPath)) !== provenance.onboardingReportSha256
  ) {
    throw new Error('build artifact manifest or onboarding report changed during MCP profile measurement')
  }
  const files = artifactFilesUnder(provenance.artifactRoot)
  const closureSha256 = sha256(files.map((file) => `${file.path}\0${file.sha256}\n`).join(''))
  if (files.length !== provenance.artifactFiles || closureSha256 !== provenance.artifactClosureSha256) {
    throw new Error('complete artifact closure changed during MCP profile measurement')
  }
}

async function measureMcpManifest(profile: ToolProfileId, provenance: BuildProvenance): Promise<McpManifestMeasurement> {
  assertBuildProvenanceUnchanged(provenance)
  const distEntry = join(repoRoot, 'dist', 'index.js')
  if (!existsSync(distEntry)) throw new Error('dist/index.js is missing; profiling requires an existing source-matched artifact')
  if (distEntry !== join(provenance.artifactRoot, 'index.js')) throw new Error('artifact root does not match dist/index.js')
  const artifactSha256 = provenance.entrypointSha256

  const evidenceRoot = join(repoRoot, '.evidence')
  mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 })
  const runDirectory = mkdtempSync(join(evidenceRoot, 'startup-context-profile-'))
  chmodSync(runDirectory, 0o700)
  const homeDir = join(runDirectory, 'home')
  const tempDir = join(runDirectory, 'tmp')
  const dataDir = join(runDirectory, 'codorq')
  for (const directory of [homeDir, tempDir, dataDir]) mkdirSync(directory, { mode: 0o700 })

  const argv = [distEntry, 'mcp', '--profile', profile]
  const stdoutPath = join(runDirectory, 'stdout.raw')
  const stderrPath = join(runDirectory, 'stderr.raw')
  const command = {
    argv: [process.execPath, ...argv],
    cwd: runDirectory,
    environment: {
      PATH: dirname(process.execPath),
      HOME: homeDir,
      TMPDIR: tempDir,
      CODORQ_DIR: dataDir,
      CODORQ_DB_ENGINE: 'sqlite',
      CODORQ_SCHEDULER_DISABLED: 'true',
      NODE_ENV: 'test'
    }
  }
  writeFileSync(join(runDirectory, 'command.json'), JSON.stringify(command, null, 2) + '\n', { mode: 0o600 })

  const outcome = await new Promise<{
    stdout: Buffer
    stderr: Buffer
    exitCode: number | null
    signal: NodeJS.Signals | null
    timedOut: boolean
    spawnError?: Error
  }>((done) => {
    const child = spawn(process.execPath, argv, {
      cwd: runDirectory,
      env: command.environment,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let timedOut = false
    let spawnError: Error | undefined
    let settled = false
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      done({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode, signal, timedOut, spawnError })
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, 60_000)
    child.stdout.on('data', (chunk: Buffer) => stdout.push(Buffer.from(chunk)))
    child.stderr.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)))
    child.on('error', (error) => {
      spawnError = error
      finish(null, null)
    })
    child.on('close', (exitCode, signal) => finish(exitCode, signal))
    child.stdin.on('error', () => undefined)
    child.stdin.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'profile', version: '1' } }
      }) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n'
    )
  })
  writeFileSync(stdoutPath, outcome.stdout, { mode: 0o600 })
  writeFileSync(stderrPath, outcome.stderr, { mode: 0o600 })

  let provenanceError: string | undefined
  try {
    assertBuildProvenanceUnchanged(provenance)
  } catch (error) {
    provenanceError = error instanceof Error ? error.message : String(error)
  }
  const receipt = {
    profile,
    argv: command.argv,
    cwd: command.cwd,
    sourceScript: { path: fileURLToPath(import.meta.url), sha256: sha256(readFileSync(fileURLToPath(import.meta.url))) },
    artifact: { path: distEntry, sha256: artifactSha256 },
    sourceCommit: provenance.sourceCommit,
    buildArtifacts: { path: provenance.buildArtifactsPath, sha256: provenance.buildArtifactsSha256 },
    onboardingReport: { path: provenance.onboardingReportPath, sha256: provenance.onboardingReportSha256 },
    artifactClosure: {
      root: provenance.artifactRoot,
      sha256: provenance.artifactClosureSha256,
      files: provenance.artifactFiles
    },
    node: { executable: process.execPath, version: process.version },
    runDirectory,
    stdoutPath,
    stderrPath,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    timedOut: outcome.timedOut,
    provenanceVerifiedAfterRun: provenanceError === undefined,
    provenanceError,
    spawnError: outcome.spawnError?.message
  }
  writeFileSync(join(runDirectory, 'result.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 })

  if (outcome.spawnError) throw new Error(`MCP profile probe could not start; receipt: ${runDirectory}: ${outcome.spawnError.message}`)
  if (provenanceError) throw new Error(`build provenance changed during MCP profile measurement; receipt: ${runDirectory}: ${provenanceError}`)
  if (outcome.timedOut || outcome.exitCode !== 0 || outcome.signal !== null) {
    throw new Error(`MCP profile probe failed (exit ${outcome.exitCode}, signal ${outcome.signal}, timedOut ${outcome.timedOut}); receipt: ${runDirectory}`)
  }

  const stdout = outcome.stdout.toString('utf8')
  for (const line of stdout.split('\n').reverse()) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      const tools = parsed?.result?.tools
      if (Array.isArray(tools)) {
        const bytes = Buffer.byteLength(JSON.stringify(tools), 'utf8')
        return {
          profile,
          tools: tools.length,
          bytes,
          approxTokens: Math.round(bytes / 4),
          toolNames: tools.map((tool: { name?: unknown }) => typeof tool?.name === 'string' ? tool.name : '<unnamed>'),
          argv: command.argv,
          sourceScript: receipt.sourceScript,
          artifact: receipt.artifact,
          sourceCommit: provenance.sourceCommit,
          buildArtifacts: receipt.buildArtifacts,
          onboardingReport: receipt.onboardingReport,
          artifactClosure: receipt.artifactClosure,
          node: receipt.node,
          runDirectory,
          stdoutPath,
          stderrPath,
          exitCode: outcome.exitCode,
          signal: outcome.signal
        }
      }
    } catch {
      continue
    }
  }
  throw new Error(`MCP profile probe returned no tools/list result; receipt: ${runDirectory}`)
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return null
  }
}

// `.mcp.json` is resolved by walking up from the working directory, nearest first, and the home
// directory's copy is part of that walk — it is where the runtime's own server is registered here.
function mcpJsonSources(): McpJsonSource[] {
  const sources: McpJsonSource[] = []
  const home = homedir()
  let dir = repoRoot
  while (true) {
    const found = readJson<{ mcpServers?: Record<string, unknown> }>(join(dir, '.mcp.json'))
    if (found?.mcpServers) sources.push({ path: join(dir, '.mcp.json').replace(home, '~'), servers: found.mcpServers })
    if (dir === home) break
    const parent = dirname(dir)
    if (parent === dir || !dir.startsWith(home)) break
    dir = parent
  }
  return sources
}

function readMcpExposure(): { exposure: ReturnType<typeof resolveMcpExposure>; regressions: string[] } | null {
  const hostConfig = readJson<ClaudeHostConfig>(join(homedir(), '.claude.json'))
  if (!hostConfig) return null
  const settings = readJson<{ enableAllProjectMcpServers?: boolean }>(
    join(homedir(), '.claude', 'settings.json')
  )
  const exposure = resolveMcpExposure(
    {
      hostConfig,
      enableAllProjectMcpServers: settings?.enableAllProjectMcpServers === true,
      mcpJson: mcpJsonSources()
    },
    repoRoot
  )
  return { exposure, regressions: findUnexpectedlyActive(exposure, MUST_BE_ABSENT) }
}

async function main() {
  const role = readFlag('--role') || 'worker'
  if (!['worker', 'lead', 'reviewer', 'qa'].includes(role)) {
    throw new Error('--role must be one of worker, lead, reviewer, or qa')
  }
  const mcpProfile = parseToolProfileId(role)
  const compareLegacy = process.argv.includes('--compare-legacy')
  const provenance = buildProvenance(readFlag('--artifact-receipt'), readFlag('--onboarding-report'))
  const transcript = readFlag('--transcript')
  const manifest = await measureMcpManifest(mcpProfile, provenance)
  const legacyManifest = compareLegacy ? await measureMcpManifest('legacy-full', provenance) : undefined

  // Post-dedupe, a session loads the canonical contract and at most one role skill on demand. The
  // old mandated trio (codorq-mcp + codorq-claude + role) is reported when those files are still the
  // installed ones, so the profile shows what this machine actually pays rather than the intent.
  const roleSkill = `codorq-${role}`
  const canonicalBytes = skillBytes('codorq')
  const onDemandBytes = skillBytes(roleSkill)

  const guidanceFiles = resolveGuidanceFiles()
  const guidanceBytes = guidanceFiles.reduce((sum, path) => sum + bytesOf(path), 0)

  const transcriptContent = transcript ? readFileSync(transcript, 'utf8') : null
  // A transcript states which skills the session really loaded and how large each body was; the
  // on-disk canonical + one-role estimate is only a fallback for a profile without one.
  const loadedSkills = transcriptContent ? parseLoadedSkillComponents(transcriptContent, skillBytes) : []

  const components: StartupComponentInput[] = [
    {
      key: 'codorq_mcp_manifest',
      bytes: manifest.bytes,
      owner: 'codorq',
      detail: `${manifest.tools} tools, as served by tools/list`
    },
    {
      key: 'claude_guidance_chain',
      bytes: guidanceBytes,
      owner: 'operator',
      detail: `${guidanceFiles.length} resolved files: ${guidanceFiles.map((path) => path.replace(homedir(), '~')).join(', ')}`
    }
  ]

  if (loadedSkills.length > 0) {
    components.push(...loadedSkills)
  } else {
    components.push(
      {
        key: 'codorq_canonical_skill',
        bytes: canonicalBytes,
        owner: 'codorq',
        detail:
          canonicalBytes > 0 ? 'the canonical bootstrap contract, loaded once' : 'not installed — run the skill install'
      },
      { key: 'codorq_role_skill', bytes: onDemandBytes, owner: 'codorq', detail: `${roleSkill}, read on demand` }
    )
  }

  let observedBaselineTokens: number | undefined
  if (transcriptContent) {
    const parsed = parseFirstRequestBaselineTokens(transcriptContent)
    if (parsed === null) throw new Error(`no assistant usage record found in ${transcript}`)
    observedBaselineTokens = parsed
    components.push(...parseInjectedStartupComponents(transcriptContent))
    const openingCheckIn = parseOpeningCheckInToolCost(transcriptContent)
    if (openingCheckIn) components.push(openingCheckIn)
  }

  const profile = buildStartupContextProfile({ components, observedBaselineTokens })
  const mcp = readMcpExposure()
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({
      ...profile,
      measurement: manifest,
      sourceCommit: provenance.sourceCommit,
      buildArtifacts: { path: provenance.buildArtifactsPath, sha256: provenance.buildArtifactsSha256 },
      onboardingReport: { path: provenance.onboardingReportPath, sha256: provenance.onboardingReportSha256 },
      artifactClosure: {
        root: provenance.artifactRoot,
        sha256: provenance.artifactClosureSha256,
        files: provenance.artifactFiles
      },
      legacyComparison: legacyManifest,
      providerNativeTokens: null,
      mcpExposure: mcp?.exposure,
      mcpRegressions: mcp?.regressions
    }, null, 2))
    return
  }
  console.log(`startup context profile — role ${role}, MCP profile ${manifest.profile}`)
  console.log(formatStartupContextProfile(profile))
  console.log(`MCP descriptor manifest: ${manifest.tools} tools, ${manifest.bytes} UTF-8 bytes, ~${manifest.approxTokens} tokens (bytes/4 estimate)`)
  console.log(`Source SHA-256: ${manifest.sourceScript.sha256}; artifact SHA-256: ${manifest.artifact.sha256}`)
  console.log(`Source commit: ${manifest.sourceCommit}; artifact closure SHA-256: ${manifest.artifactClosure.sha256} (${manifest.artifactClosure.files} files)`)
  console.log(`Build artifacts: ${manifest.buildArtifacts.path} (${manifest.buildArtifacts.sha256})`)
  console.log(`Onboarding report: ${manifest.onboardingReport.path} (${manifest.onboardingReport.sha256})`)
  console.log(`Node: ${manifest.node.version} (${manifest.node.executable}); exit ${manifest.exitCode}, signal ${manifest.signal ?? 'none'}`)
  console.log(`Raw stdout: ${manifest.stdoutPath}; raw stderr: ${manifest.stderrPath}`)
  if (legacyManifest) {
    console.log(`Same-artifact legacy-full comparison: ${legacyManifest.tools} tools, ${legacyManifest.bytes} UTF-8 bytes, ~${legacyManifest.approxTokens} tokens (bytes/4 estimate)`)
    console.log(`Legacy raw stdout: ${legacyManifest.stdoutPath}; raw stderr: ${legacyManifest.stderrPath}`)
  }
  console.log('Provider/native-client token count: unavailable (no native client or tokenizer was used)')
  if (mcp) {
    console.log('')
    console.log(formatMcpExposure(mcp.exposure, repoRoot))
    if (mcp.regressions.length > 0) {
      console.log(`WARNING: expected to be absent but globally configured: ${mcp.regressions.join(', ')}`)
    }
  }
}

main().catch((error: unknown) => {
  console.error(`startup-context-profile failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
