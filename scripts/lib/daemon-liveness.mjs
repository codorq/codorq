/**
 * Ownership evidence the runtime writes about its own background daemons.
 *
 * Reaping a superseded daemon needs to know that a recorded pid is ours before signalling it, and
 * `ps` cannot always answer: in a sandboxed environment it exits 127 with "operation not
 * permitted" (finding eaa8df88). Since an unprovable pid must never be signalled (finding
 * 2baa7cfb), `ps` being the only evidence meant duplicate daemons stacked forever wherever the
 * process table is unreadable - the very defect reaping exists to prevent.
 *
 * A daemon that keeps refreshing a file only it was told to write supplies proof `ps` cannot: a pid
 * recycled onto an unrelated process is not refreshing our state. Staleness is the safety boundary
 * - an old record proves nothing about who holds the pid now, and a daemon that stopped refreshing
 * is no longer the problem a reap would solve.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs'

/** Generous next to the default 30s beat: three missed refreshes, floored so a fast test interval still has room. */
export function daemonLivenessStaleMs(intervalMs) {
  const interval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 30_000
  return Math.max(interval * 3, 90_000)
}

export function writeDaemonLiveness(path, input) {
  if (!path) return
  try {
    writeFileSync(
      path,
      JSON.stringify({
        pid: input.pid,
        role: input.role ?? null,
        registrationId: input.registrationId ?? null,
        at: new Date(input.now ?? Date.now()).toISOString()
      })
    )
  } catch {
    // Best-effort: a daemon must never fail to start or beat because this file could not be written.
    // Losing it costs the ps-free proof, and ownership then falls back to ps or to not signalling.
  }
}

export function clearDaemonLiveness(path) {
  if (!path) return
  try {
    rmSync(path, { force: true })
  } catch {
    // Already gone, or not ours to remove.
  }
}

export function readDaemonLiveness(path, readFile = readFileSync) {
  if (!path) return null
  let parsed
  try {
    parsed = JSON.parse(String(readFile(path, 'utf-8')))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const pid = Number(parsed.pid)
  const at = Date.parse(String(parsed.at))
  if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isFinite(at)) return null
  return { pid, at, role: typeof parsed.role === 'string' ? parsed.role : null }
}

/**
 * True only when one of the given records names this exact pid and was refreshed inside the
 * freshness window. Anything else - no record, another pid, a lapsed timestamp - is not proof.
 */
export function isLiveRecordedDaemonPid(pid, paths, options = {}) {
  if (!pid) return false
  const now = options.now ?? Date.now()
  const staleMs = options.staleMs ?? daemonLivenessStaleMs(undefined)
  const readFile = options.readFile ?? readFileSync
  for (const path of paths ?? []) {
    const record = readDaemonLiveness(path, readFile)
    if (!record || record.pid !== pid) continue
    if (now - record.at <= staleMs) return true
  }
  return false
}
