import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Fixture roots used to be fixed /tmp/codorq-test* paths. Every sibling worktree on the
// host shared them, so two agents running the suite at once wrote over each other and
// produced failures that vanished on rerun. Scoping the root to the owning process keeps
// concurrent runs apart while leaving everything inside one process sharing exactly as
// before — several tests deliberately point two services at one dataDir.
export const FIXTURES_PARENT = join(tmpdir(), 'codorq-test-fixtures')
const OWNER_PREFIX = 'pid-'
const STALE_AFTER_MS = 60 * 60 * 1000

let fixtureRoot: string | undefined

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to another user — still alive.
    // Only ESRCH proves the owner is gone.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// A run killed outright never reaches the exit handler, so roots would accumulate.
// Only reap one whose owner is provably gone and which is old enough that a recycled
// pid cannot be mistaken for the original owner.
export function reapAbandonedFixtureRoots(): void {
  let entries: string[]
  try {
    entries = readdirSync(FIXTURES_PARENT)
  } catch {
    return
  }
  const now = Date.now()
  for (const entry of entries) {
    if (!entry.startsWith(OWNER_PREFIX)) continue
    const pid = Number(entry.slice(OWNER_PREFIX.length))
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue
    const path = join(FIXTURES_PARENT, entry)
    try {
      if (now - statSync(path).mtimeMs < STALE_AFTER_MS) continue
      if (isProcessAlive(pid)) continue
      rmSync(path, { recursive: true, force: true })
    } catch {
      // another process may be reaping the same entry; losing the race is harmless
    }
  }
}

/** Fixture root owned by this process. Created on first use and removed on exit. */
export function testFixtureRoot(): string {
  if (fixtureRoot) return fixtureRoot
  const root = join(FIXTURES_PARENT, `${OWNER_PREFIX}${process.pid}`)
  mkdirSync(root, { recursive: true })
  fixtureRoot = root
  reapAbandonedFixtureRoots()
  process.on('exit', () => {
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

/** Path inside this process's fixture root. Replaces hard-coded /tmp/codorq-test* paths. */
export function testFixturePath(...segments: string[]): string {
  return join(testFixtureRoot(), ...segments)
}
