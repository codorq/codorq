/**
 * Ownership probe for pids recorded in channel state.
 *
 * Before signalling a recorded pid the presence hook asks `ps` what that process is running, so a
 * pid recycled after the prior daemon exited is never mistaken for a Codorq daemon. Two different
 * answers used to collapse into the empty string - "ps says this pid runs something else" and "ps
 * could not tell us" - and only the first is evidence that a pid is innocent. Extracted from the
 * hook so both halves of the decision are directly testable with an injected spawnSync.
 */

export const PS_PROBE_ATTEMPTS = 3
export const PS_PROBE_RETRY_MS = 25

const OWNED_SCRIPTS = ['channel-presence-heartbeat.mjs', 'channel-inbox-poller.mjs']

/**
 * @param {number} pid
 * @param {{
 *   psBin?: string,
 *   spawnSync: (command: string, args: string[], options: object) => { status: number, stdout: string },
 *   isProcessAlive: (pid: number) => boolean,
 *   sleep?: (ms: number) => void,
 *   attempts?: number,
 *   retryMs?: number,
 *   isLiveRecordedDaemonPid?: (pid: number) => boolean
 * }} deps
 * @returns {{ readable: boolean, command: string }}
 */
export function probeCommandForPid(pid, deps) {
  const attempts = Number.isInteger(deps.attempts) && deps.attempts > 0 ? deps.attempts : PS_PROBE_ATTEMPTS
  const retryMs = Number.isFinite(deps.retryMs) ? deps.retryMs : PS_PROBE_RETRY_MS
  // The failure this retry exists for is transient by nature: on a saturated machine the fork for
  // ps loses to EAGAIN and the probe comes back unreadable, so the caller cannot tell an owned
  // daemon from an innocent recycled pid. A few attempts a few milliseconds apart clear that
  // without touching the case where ps genuinely answers.
  let probe = probeOnce(pid, deps)
  for (let attempt = 2; !probe.readable && attempt <= attempts; attempt += 1) {
    if (typeof deps.sleep === 'function') deps.sleep(retryMs)
    probe = probeOnce(pid, deps)
  }
  return probe
}

function probeOnce(pid, deps) {
  try {
    const result = deps.spawnSync(deps.psBin || 'ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf-8' })
    if ((result?.status ?? 1) !== 0) {
      // ps also exits non-zero for a pid that no longer exists, which is a real answer.
      return deps.isProcessAlive(pid) ? { readable: false, command: '' } : { readable: true, command: '' }
    }
    return { readable: true, command: String(result.stdout || '').trim() }
  } catch {
    return { readable: false, command: '' }
  }
}

/**
 * True only when ps positively identifies the pid as one of this hook's own daemons.
 *
 * @param {number} pid
 * @param {Parameters<typeof probeCommandForPid>[1]} deps
 */
export function isOwnPresenceChildPid(pid, deps) {
  if (!pid) return false
  const probe = probeCommandForPid(pid, deps)
  // An answering ps decides. It is the only evidence that describes the process holding the pid
  // right now; a liveness record describes who held it when the record was last written. Consulting
  // the record first let a stale one outrank a working ps, so a pid recycled after an ungraceful
  // daemon death - the record survives, because only a clean exit clears it - was signalled while
  // ps was sitting there ready to say it belonged to something else entirely (finding a66895c7).
  if (probe.readable) return OWNED_SCRIPTS.some((script) => probe.command.includes(script))
  // Only once ps cannot answer does our own evidence apply, which is the case it was written for:
  // in a sandboxed environment ps exits 127 (finding eaa8df88), and with ps as the only evidence
  // the fail-closed rule below - correct in itself - left duplicate daemons stacking forever.
  if (typeof deps.isLiveRecordedDaemonPid === 'function' && deps.isLiveRecordedDaemonPid(pid)) {
    return true
  }
  // Fail closed (finding 2baa7cfb): a pid that stays unreadable through every attempt, and that no
  // daemon of ours is refreshing a record for, is not signalled. The pid comes from a persisted
  // state file and may have been recycled, so accepting liveness as ownership would let a
  // permanently unavailable or denied ps turn any live process at that pid into a SIGTERM target.
  // Conflating an unreadable probe with "this pid is not ours" was the original bug - it skipped the
  // reap exactly when the machine was busiest and left a superseded daemon refreshing a stale
  // identity - and the bounded retry is what fixes that without giving up the recycled-pid
  // protection when ps never answers at all.
  return false
}

/**
 * @param {number} pid
 * @param {Parameters<typeof probeCommandForPid>[1]} deps
 */
export function isOwnHeartbeatDaemonPid(pid, deps) {
  if (!pid) return false
  return probeCommandForPid(pid, deps).command.includes('channel-presence-heartbeat.mjs')
}
