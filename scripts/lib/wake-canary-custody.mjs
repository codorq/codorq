import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

function inside(parent, path) {
  const tail = relative(parent, path)
  return tail === '' || (tail !== '..' && !tail.startsWith('../') && !isAbsolute(tail))
}

/** Canonicalize trusted ancestors and refuse symlinks below them, even dangling ones. */
export function physicalCanaryPath(path) {
  const absolute = resolve(path)
  const parent = dirname(absolute)
  if (parent === absolute) return realpathSync(absolute)
  // macOS exposes these operating-system aliases. They are independent of any canary input.
  if (['/tmp', '/var'].includes(absolute) && realpathSync(absolute) === '/private' + absolute) return '/private' + absolute
  const canonical = join(physicalCanaryPath(parent), relative(parent, absolute))
  const stat = lstatSync(canonical, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) throw new Error('canary path contains a symbolic link: ' + canonical)
  return canonical
}

export function validateCanaryPaths({ candidate, out, canaryHome, operatorHome, operatorData, runner }) {
  const paths = Object.fromEntries(Object.entries({ candidate, out, canaryHome, operatorHome, operatorData, runner })
    .map(([name, value]) => [name, physicalCanaryPath(value)]))
  const protectedDirs = [paths.operatorData, paths.candidate, paths.runner, ...['.claude', '.codex', '.gemini', '.config', '.docker', '.ssh']
    .map(name => join(paths.operatorHome, name))]
  const writable = [paths.out, paths.canaryHome]
  for (const dest of writable) {
    if (inside(dest, paths.operatorHome) || protectedDirs.some(dir => inside(dir, dest) || inside(dest, dir))) {
      throw new Error('canary path overlaps protected files: ' + dest)
    }
  }
  if (inside(paths.out, paths.canaryHome) || inside(paths.canaryHome, paths.out)) throw new Error('output overlaps canary HOME')
  if (lstatSync(paths.out, { throwIfNoEntry: false })) throw new Error('evidence directory already exists')
  if (!lstatSync(paths.canaryHome, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(join(paths.canaryHome, 'workspace'), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('prepare a dedicated canary HOME and workspace before running')
  }
  for (const name of ['workspace', 'workspace/.claude', 'workspace/.claude/settings.json',
    '.claude', '.codex', '.gemini', '.config', '.docker']) {
    physicalCanaryPath(join(paths.canaryHome, name))
  }
  if (existsSync(join(paths.canaryHome, 'workspace', '.claude', 'settings.json'))) throw new Error('existing Claude project settings')
  const marker = join(paths.canaryHome, '.codorq-wake-canary-home')
  const markerStat = lstatSync(marker, { throwIfNoEntry: false })
  if (!markerStat?.isFile() || markerStat.nlink !== 1 || markerStat.uid !== process.getuid?.() ||
    readFileSync(marker, 'utf8').trim() !== 'codorq-wake-canary-home-v1') {
    throw new Error('dedicated canary HOME ownership marker is missing or invalid')
  }
  return paths
}

export function assertOwnedDirectoryTree(root) {
  const uid = process.getuid?.()
  function visit(dir) {
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022)) throw new Error('canary directory is not privately owned: ' + dir)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (!entry.isFile()) throw new Error('canary directory contains a non-regular entry: ' + path)
      else {
        const file = lstatSync(path)
        if (file.nlink !== 1 || file.uid !== uid || (file.mode & 0o022)) throw new Error('canary file is not privately owned: ' + path)
      }
    }
  }
  visit(root)
}

export function reserveCanaryPaths(out, home) {
  const lockPath = join(home, '.codorq-wake-canary.lock')
  const fd = openSync(lockPath, 'wx', 0o600)
  closeSync(fd)
  try {
    mkdirSync(out, { mode: 0o700 })
  } catch (error) {
    unlinkSync(lockPath)
    throw error
  }
  return lockPath
}

export function spawnCanaryRuntime(command, { env, cwd, logPath }) {
  const log = openSync(logPath, 'wx', 0o600)
  try {
    return spawn(command[0], command.slice(1), { detached: true, env, cwd, stdio: ['ignore', log, log] })
  } finally {
    closeSync(log)
  }
}

export function hashCanaryFiles(root, entries) {
  const hash = createHash('sha256')
  const files = []
  function visit(name) {
    const path = join(root, name)
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) visit(join(name, entry))
    } else if (stat.isFile() && stat.nlink === 1) {
      files.push([name, createHash('sha256').update(readFileSync(path)).digest('hex')])
    } else {
      throw new Error('non-regular file in canary provenance: ' + path)
    }
  }
  for (const name of entries) visit(name)
  return hash.update(JSON.stringify(files)).digest('hex')
}

/** Continue independent teardown steps after a failure and require positive closure. */
export async function settleCanaryCleanup(steps) {
  const results = {}
  for (const [name, step] of Object.entries(steps)) {
    try {
      results[name] = await step()
    } catch (error) {
      results[name] = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  return { ok: Object.values(results).every(result => result.ok === true), steps: results }
}
