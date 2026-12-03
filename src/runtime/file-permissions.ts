import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  type Stats
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'

export const PRIVATE_DIRECTORY_MODE = 0o700
export const PRIVATE_FILE_MODE = 0o600
export const PRIVATE_RUNTIME_UMASK = 0o077

export interface FileModeChange {
  path: string
  previousMode: number
  mode: number
}

/**
 * Subdirectories of the data directory that hold runtime-owned private state. Only these are
 * walked. Everything else at the top level is left alone: `worktrees/` and `workspaces/` hold git
 * checkouts and operator source trees, where a recursive chmod strips the execute bit from every
 * hook script and takes minutes on a real installation.
 */
export const RUNTIME_OWNED_SUBTREES = [
  '.codorq',
  'backups',
  'channel-events',
  'channel-inbox',
  'channel-state',
  'checkin-injections',
  'diagnostics',
  'events',
  'feedback',
  'hook-state',
  'launches',
  'locks',
  'logs',
  'memory',
  'opencode-adapter',
  'payload-cache',
  'runtime-logs',
  'snapshots'
]

const hardenedDataDirs = new Set<string>()

export function activatePrivateRuntimePermissions(
  dataDir: string,
  onTightened?: (change: FileModeChange) => void,
  options?: { migrate?: boolean }
): FileModeChange[] {
  assertSafePrivateDirectory(dataDir)
  if (process.platform !== 'win32') process.umask(PRIVATE_RUNTIME_UMASK)
  // Identity inspection uses the private umask for its own writes, but cannot repair peer state.
  if (options?.migrate === false) return []
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  }
  // loadConfig runs on every CLI invocation, and the web and MCP servers call it too. The sweep
  // is a startup repair for state written before these modes existed, not a per-call invariant:
  // artifacts created afterwards are covered by the umask and by ensurePrivate*.
  const resolvedDataDir = resolve(dataDir)
  if (hardenedDataDirs.has(resolvedDataDir)) return []
  const changes = hardenPrivateDataDir(dataDir, onTightened)
  hardenedDataDirs.add(resolvedDataDir)
  return changes
}

/**
 * Hardens the data directory itself, the files directly inside it (databases and their sidecars,
 * MEMORY.md, the socket state file), and the runtime-owned subtrees named above.
 */
export function hardenPrivateDataDir(
  dataDir: string,
  onTightened?: (change: FileModeChange) => void
): FileModeChange[] {
  if (process.platform === 'win32' || !existsSync(dataDir)) return []
  const changes: FileModeChange[] = []
  const collect = (change: FileModeChange): void => {
    changes.push(change)
    onTightened?.(change)
  }
  applyPrivateMode(dataDir, PRIVATE_DIRECTORY_MODE, collect)
  for (const entry of readdirSync(dataDir)) {
    const path = join(dataDir, entry)
    // SQLite can unlink WAL/SHM files after readdir but before lstat or chmod.
    // Only disappearing children are optional; root and permission failures still propagate.
    let stat: Stats
    try {
      stat = lstatSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (stat.isSymbolicLink()) continue
    if (!stat.isDirectory()) {
      applyPrivateMode(path, PRIVATE_FILE_MODE, collect, stat, true)
      continue
    }
    if (!RUNTIME_OWNED_SUBTREES.includes(entry)) continue
    changes.push(...hardenPrivateTree(path, onTightened))
  }
  return changes
}

export function ensurePrivateDirectory(path: string): void {
  assertSafePrivateDirectory(path)
  mkdirSync(path, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  enforcePrivateMode(path, PRIVATE_DIRECTORY_MODE)
}

export function ensurePrivateFile(path: string): void {
  if (!existsSync(path)) return
  enforcePrivateMode(path, PRIVATE_FILE_MODE)
}

export function hardenPrivateTree(
  root: string,
  onTightened?: (change: FileModeChange) => void
): FileModeChange[] {
  if (process.platform === 'win32' || !existsSync(root)) return []
  const changes: FileModeChange[] = []
  visit(root)
  return changes

  function visit(path: string): void {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) return
    // A directory that carries a .git entry is a checkout, not runtime state. Chmodding it would
    // strip execute bits from tracked scripts and show every file as modified under core.fileMode.
    if (stat.isDirectory() && existsSync(join(path, '.git'))) return
    const targetMode = stat.isDirectory() ? PRIVATE_DIRECTORY_MODE : PRIVATE_FILE_MODE
    applyPrivateMode(path, targetMode, (change) => {
      changes.push(change)
      onTightened?.(change)
    }, stat)
    if (!stat.isDirectory()) return
    for (const entry of readdirSync(path)) {
      visit(join(path, entry))
    }
  }
}

function applyPrivateMode(
  path: string,
  targetMode: number,
  collect: (change: FileModeChange) => void,
  known?: Stats,
  allowMissing = false
): void {
  const stat = known || lstatSync(path)
  const previousMode = stat.mode & 0o7777
  if (previousMode === targetMode) return
  try {
    chmodSync(path, targetMode)
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  collect({ path, previousMode, mode: targetMode })
}

function enforcePrivateMode(path: string, mode: number): void {
  if (process.platform === 'win32') return
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return
  if ((stat.mode & 0o7777) !== mode) chmodSync(path, mode)
}

function assertSafePrivateDirectory(path: string): void {
  const candidate = resolve(path)
  const unsafe = new Set([
    parse(candidate).root,
    resolve(homedir()),
    resolve(tmpdir()),
    resolve('/tmp'),
    resolve('/private/tmp')
  ])
  if (unsafe.has(candidate)) {
    throw new Error(`Refusing to apply Codorq private modes to broad directory: ${candidate}`)
  }
}
