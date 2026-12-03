#!/usr/bin/env node
// Fast pure-unit check lane (task c5bb3875). Runs only the test files listed in
// scripts/pure-unit-manifest.json. Whether a file is effect-free is a review judgment; this script
// fences that judgment so that nothing unreviewed runs:
//
// - every listed test and every module it reaches is pinned by the SHA-256 of its reviewed content,
//   and any content change blocks the run until a reviewer updates the pin (pins are never refreshed
//   automatically);
// - the static import walk must stay inside the approved modules and the package allowlists below,
//   which live here rather than in the manifest so a manifest edit alone cannot admit a terminal,
//   database, process, network or provider dependency;
// - an import() whose argument is anything but one closed string literal, or any require(),
//   createRequire, eval or new Function anywhere in the closure, blocks the run, because a static
//   walk cannot see where such an edge leads.
//
// The walk is regex-based. It does not prove the absence of ambient effects (for example a global
// fetch or process access added to an approved module); the content pins make every such edit a
// new review. The scrubbed environment and owned temporary HOME/TMPDIR limit what leaks in from the
// caller; they do not sandbox network or process access. `npm run test` and CI are unchanged.
//
// Usage: node scripts/test-pure-units.mjs            validate, then run the listed tests
//        node scripts/test-pure-units.mjs --check    validate and print the plan only
//        node scripts/test-pure-units.mjs --check --manifest <path>   validate another manifest

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const defaultManifest = join(rootDir, 'scripts', 'pure-unit-manifest.json')

/** Package imports a pure test or any module it reaches may use. */
const PURE_PACKAGES = new Set(['node:test', 'node:assert', 'node:assert/strict', 'zod'])
/** A repo-read test may also read repository files; its own source may not call any writer below. */
const REPO_READ_PACKAGES = new Set([...PURE_PACKAGES, 'node:fs', 'node:path', 'node:url'])
const REPO_READ_FORBIDDEN_CALLS = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|mkdirSync|mkdir|mkdtempSync|mkdtemp|rmSync|rm|rmdirSync|unlinkSync|unlink|renameSync|rename|copyFileSync|cpSync|createWriteStream|symlinkSync|chmodSync|truncateSync)\s*\(/
/** Edges a static walk cannot follow. Matches in comments or strings also block: fail closed. */
const UNFOLLOWABLE_EDGE = /\brequire\s*\(|\bcreateRequire\b|\bnew\s+Function\s*\(|\beval\s*\(/
/** Every import( must take one complete quoted literal and close at once; concatenation, templates or any expression block. */
const DYNAMIC_IMPORT = /\bimport\s*\(/g
const CLOSED_LITERAL_ARGUMENT = /^\s*(['"])[^'"\\\n]*\1\s*\)/
const TEST_FILE = /^tests\/[A-Za-z0-9._-]+\.test\.ts$/
const SHA256 = /^[0-9a-f]{64}$/
const MODULE_ROOTS = ['src/', 'web/src/', 'scripts/lib/']
const IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm

function fail(message) {
  console.error(`[test:pure] blocked: ${message}`)
  process.exit(2)
}

function readManifest(path) {
  let manifest
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    fail(`cannot read manifest ${relative(rootDir, path)}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!manifest || manifest.version !== 2 || !Array.isArray(manifest.tests) || !Array.isArray(manifest.approvedModules)) {
    fail('manifest must be { version: 2, tests: [...], approvedModules: [...] }')
  }
  if (manifest.tests.length === 0) fail('manifest selects no tests')
  return manifest
}

function resolveImport(fromFile, specifier) {
  const target = posix.normalize(posix.join(posix.dirname(fromFile), specifier))
  const candidates = [target, target.replace(/\.js$/, '.ts'), target.replace(/\.js$/, '.tsx'), `${target}.ts`, `${target}.tsx`]
  return candidates.find((candidate) => existsSync(join(rootDir, candidate)) && statSync(join(rootDir, candidate)).isFile()) ?? null
}

/** Reads one file, checks its pinned content, and returns its runtime imports (type-only statements are erased). */
function readPinned(file, pinned) {
  const bytes = readFileSync(join(rootDir, file))
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== pinned) fail(`${file}: content changed since review (pinned ${pinned}, now ${actual}); review the change and update the pin`)
  const text = bytes.toString('utf8')
  if (UNFOLLOWABLE_EDGE.test(text)) fail(`${file}: contains a require, createRequire, eval or new Function`)
  for (const call of text.matchAll(DYNAMIC_IMPORT)) {
    if (!CLOSED_LITERAL_ARGUMENT.test(text.slice(call.index + call[0].length))) fail(`${file}: contains an import() whose argument is not one closed string literal`)
  }
  const imports = []
  for (const match of text.matchAll(IMPORT)) {
    const statementStart = text.lastIndexOf('\n', match.index) + 1
    if (/^\s*(?:import|export)\s+type\b/.test(text.slice(statementStart, match.index + match[0].length))) continue
    imports.push(match[1])
  }
  return { text, imports }
}

function validate(manifest) {
  const approved = new Map()
  for (const entry of manifest.approvedModules) {
    const path = entry?.path
    if (typeof path !== 'string' || !MODULE_ROOTS.some((root) => path.startsWith(root)) || path.includes('..') || !existsSync(join(rootDir, path))) {
      fail(`approved module is not an existing file under ${MODULE_ROOTS.join(', ')}: ${JSON.stringify(entry)}`)
    }
    if (typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) fail(`${path}: approved module needs a sha256 content pin`)
    if (approved.has(path)) fail(`${path}: approved twice`)
    approved.set(path, entry.sha256)
  }
  const files = []
  const reached = new Set()
  for (const entry of manifest.tests) {
    const file = entry?.file
    const kind = entry?.class
    if (typeof file !== 'string' || !TEST_FILE.test(file)) fail(`test entry is not one tests/<name>.test.ts file: ${JSON.stringify(entry)}`)
    if (kind !== 'pure' && kind !== 'repo-read') fail(`${file}: class must be "pure" or "repo-read"`)
    if (typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) fail(`${file}: test needs a sha256 content pin`)
    if (!existsSync(join(rootDir, file))) fail(`${file}: listed test does not exist`)
    if (files.includes(file)) fail(`${file}: listed twice`)
    files.push(file)

    const own = readPinned(file, entry.sha256)
    if (kind === 'repo-read' && REPO_READ_FORBIDDEN_CALLS.test(own.text)) fail(`${file}: repo-read test calls a file writer`)
    const queue = [{ module: file, imports: own.imports, allowed: kind === 'pure' ? PURE_PACKAGES : REPO_READ_PACKAGES }]
    const seen = new Set([file])
    while (queue.length > 0) {
      const { module, imports, allowed } = queue.shift()
      for (const specifier of imports) {
        if (!specifier.startsWith('.')) {
          if (!allowed.has(specifier)) fail(`${file}: ${module} imports package ${JSON.stringify(specifier)}, which this lane does not allow`)
          continue
        }
        const target = resolveImport(module, specifier)
        if (!target) fail(`${file}: ${module} imports ${JSON.stringify(specifier)}, which does not resolve`)
        if (!approved.has(target)) fail(`${file}: reaches ${target}, which is not an approved module`)
        if (seen.has(target)) continue
        seen.add(target)
        reached.add(target)
        // Reached source modules are held to the pure package list whatever the test's class.
        queue.push({ module: target, imports: readPinned(target, approved.get(target)).imports, allowed: PURE_PACKAGES })
      }
    }
  }
  const unused = [...approved.keys()].filter((module) => !reached.has(module))
  if (unused.length > 0) fail(`approved modules no listed test reaches (remove them): ${unused.join(', ')}`)
  return { files, modules: [...reached].sort() }
}

// CI sizes the wrapper's host reserve for its runner (.github/workflows/ci.yml). These two keys, and
// nothing else from the caller's CODORQ_TEST_* settings, pass through the scrub; a malformed value
// refuses the lane rather than silently falling back to the 16 GiB default.
const FORWARDED_RESERVE_KEYS = ['CODORQ_TEST_HOST_RESERVE_MB', 'CODORQ_TEST_CAMPAIGN_RESERVE_MB']

export function forwardedReserveEnv(source = process.env) {
  const forwarded = {}
  for (const key of FORWARDED_RESERVE_KEYS) {
    const value = source[key]
    if (value === undefined) continue
    if (!/^[1-9][0-9]{0,6}$/.test(value)) {
      throw new Error(`${key} must be a positive whole number of MiB, got ${JSON.stringify(String(value).slice(0, 40))}`)
    }
    forwarded[key] = value
  }
  return forwarded
}

// The wrapper's own default lease directory for this user (resolveCampaignConfig in
// scripts/lib/test-campaign-lease.mjs), derived from the caller's HOME before the sandbox replaces
// it. The pure lane therefore joins the host-wide admission like every other wrapped run; an
// incoming CODORQ_TEST_CAMPAIGN_DIR is never read.
export function hostCampaignDir(homeDir = homedir()) {
  return join(homeDir, '.codorq', 'test-campaigns')
}

// A pure lane started inside a supervised campaign would start a second wrapper whose group sits
// outside that campaign's accounting. Like the wrapper itself, it refuses rather than scrubbing the
// marker away; the marker is only detected, never forwarded or trusted.
export function nestedCampaignProblem(source = process.env) {
  return source.CODORQ_TEST_CAMPAIGN_RUN_ID
    ? 'started inside a supervised test campaign (CODORQ_TEST_CAMPAIGN_RUN_ID is set); nested campaigns are refused'
    : null
}

export function scrubbedEnv(sandbox, source = process.env, campaignDir = hostCampaignDir()) {
  const env = {
    PATH: source.PATH ?? '',
    HOME: join(sandbox, 'home'),
    TMPDIR: join(sandbox, 'tmp'),
    TMUX_TMPDIR: join(sandbox, 'tmux'),
    CODORQ_CAPTURE_LOG_DIR: join(sandbox, 'capture'),
    NODE_ENV: 'test',
    NO_UPDATE_NOTIFIER: '1',
    npm_config_update_notifier: 'false',
    CODORQ_TEST_CAMPAIGN_DIR: campaignDir,
    ...forwardedReserveEnv(source)
  }
  if (source.LANG) env.LANG = source.LANG
  return env
}

function main() {
  const args = process.argv.slice(2)
  let checkOnly = false
  let manifestArg
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--check') checkOnly = true
    else if (args[index] === '--manifest' && manifestArg === undefined && index + 1 < args.length) manifestArg = args[++index]
    else fail(`unknown argument ${JSON.stringify(args[index])}; tests are selected only by the manifest`)
  }
  if (manifestArg !== undefined && !checkOnly) fail('--manifest is accepted only with --check')
  const manifestPath = manifestArg === undefined ? defaultManifest : resolve(manifestArg)
  const manifest = readManifest(manifestPath)
  const plan = validate(manifest)
  const manifestHash = createHash('sha256').update(readFileSync(manifestPath)).digest('hex')
  console.log(`[test:pure] manifest ${relative(rootDir, manifestPath)} sha256 ${manifestHash}`)
  console.log(`[test:pure] ${plan.files.length} test files, ${plan.modules.length} approved modules reached, all content pins match, node ${process.version}`)
  if (checkOnly) {
    for (const file of plan.files) console.log(`  ${file}`)
    process.exit(0)
  }

  const nested = nestedCampaignProblem()
  if (nested) fail(nested)
  try {
    forwardedReserveEnv()
  } catch (error) {
    fail(error.message)
  }

  const campaignDir = hostCampaignDir()
  const sandbox = mkdtempSync(join(tmpdir(), 'codorq-test-pure-'))
  let status = 1
  try {
    for (const dir of ['home', 'tmp', 'tmux', 'capture']) mkdirSync(join(sandbox, dir))
    const result = spawnSync(process.execPath, [
      join(rootDir, 'scripts', 'run-tests.mjs'), '--import', 'tsx', '--test', '--test-concurrency=2', '--test-timeout=60000', ...plan.files
    ], { cwd: rootDir, env: scrubbedEnv(sandbox, process.env, campaignDir), stdio: 'inherit' })
    status = result.status ?? 1
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
    if (existsSync(sandbox)) {
      console.error(`[test:pure] sandbox was not removed: ${sandbox}`)
      status = status || 1
    }
  }
  process.exit(status)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main()
