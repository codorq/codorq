/**
 * Ownership-scoped teardown for a test process tree.
 *
 * A test run is spawned into its own process group, so the group id is the ownership token: every
 * descendant a test forks inherits it, and nothing else on the machine carries it. That is what
 * makes "kill the tree" safe to do mechanically - the shared Codorq runtime, a dev server, and
 * another agent's suite all sit in their own groups and can never be selected here.
 *
 * The escalation is deliberate: SIGTERM first so a child can run its own cleanup, then SIGKILL for
 * whatever ignored it, and only after a bounded grace period so a slow but co-operating child is
 * not killed mid-cleanup.
 */

export const DEFAULT_GRACE_MS = 5000
export const DEFAULT_POLL_MS = 100

// Every probe is bounded: a ps or sysctl that hangs or floods reads as unknown instead of blocking
// supervision or teardown.
export const PROBE_OPTIONS = Object.freeze({ encoding: 'utf-8', timeout: 2000, maxBuffer: 8 * 1024 * 1024, killSignal: 'SIGKILL' })

/** Output of one bounded probe, or null when it failed, timed out or was cut off. */
export function runProbe(deps, command, args) {
  const result = deps.spawnSync(command, args, PROBE_OPTIONS)
  if (!result || result.error || result.status !== 0) return null
  return String(result.stdout ?? '')
}

/**
 * The process table as pid, group, RSS and start time. Every row must parse: a truncated or
 * malformed table is unreadable, never a smaller one.
 */
export function readProcessTable(deps) {
  const stdout = runProbe(deps, deps.psBin || 'ps', ['-A', '-o', 'pid=,pgid=,rss=,lstart='])
  if (stdout === null) return { readable: false, rows: [] }
  const rows = []
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    const [pid, pgid, rss, ...birth] = line.trim().split(/\s+/)
    const row = { pid: Number(pid), pgid: Number(pgid), rssKb: Number(rss), birth: birth.join(' ') }
    const valid = [row.pid, row.pgid, row.rssKb].every((value) => Number.isSafeInteger(value) && value >= 0) && row.birth !== ''
    if (!valid) return { readable: false, rows: [] }
    rows.push(row)
  }
  return rows.length > 0 ? { readable: true, rows } : { readable: false, rows: [] }
}

/** Members of one process group with their start times. The group leader is included. */
export function listProcessGroupMembers(pgid, deps) {
  const table = readProcessTable(deps)
  if (!table.readable) return { readable: false, pids: [], members: [] }
  const members = table.rows.filter((row) => row.pgid === pgid).map(({ pid, birth }) => ({ pid, birth }))
  return { readable: true, pids: members.map((member) => member.pid), members }
}

/**
 * Why a teardown request was refused. A refusal is a correctness result, not an error: it means the
 * request could not be proven to name the tree we own.
 */
export function classifyTeardownTarget(pgid, deps) {
  if (!Number.isInteger(pgid) || pgid <= 1) return { ok: false, reason: 'invalid_pgid' }
  // Never signal our own group: that would take down the runner (and whatever launched it) instead
  // of the tree it owns.
  if (pgid === deps.ownPgid) return { ok: false, reason: 'own_process_group' }
  const members = listProcessGroupMembers(pgid, deps)
  // ps that cannot answer is not evidence of an empty group, and signalling a group we cannot see
  // is exactly the pid-reuse gamble this refuses to take.
  if (!members.readable) return { ok: false, reason: 'process_table_unreadable' }
  if (members.pids.length === 0) return { ok: false, reason: 'already_exited' }
  // The leader is reaped before its descendants in a normal exit, and once the group is empty its id
  // can be recycled. A pid alone is not an identity either, so ownership needs at least one member
  // whose pid and start time were recorded while the leader was provably ours.
  if (deps.recordedMembers && !members.members.some((member) => deps.recordedMembers.get(member.pid) === member.birth)) {
    return { ok: false, reason: 'pid_reuse_ambiguous' }
  }
  return { ok: true, pids: members.pids }
}

/**
 * Terminate an owned process group. Idempotent: repeated calls on a drained group report
 * already_exited rather than signalling anything.
 */
export async function drainProcessGroup(pgid, deps) {
  const graceMs = Number.isFinite(deps.graceMs) ? deps.graceMs : DEFAULT_GRACE_MS
  const pollMs = Number.isFinite(deps.pollMs) ? deps.pollMs : DEFAULT_POLL_MS
  const target = classifyTeardownTarget(pgid, deps)
  if (!target.ok) {
    // Only an empty or never-created group is a known closure; every other refusal is unknown.
    const known = target.reason === 'already_exited' || target.reason === 'invalid_pgid'
    return { signalled: false, reason: target.reason, survivors: known ? [] : null }
  }

  deps.signalGroup(pgid, 'SIGTERM')
  const deadline = deps.now() + graceMs
  while (deps.now() < deadline) {
    await deps.sleep(pollMs)
    const members = listProcessGroupMembers(pgid, deps)
    if (!members.readable) break
    if (members.pids.length === 0) {
      return { signalled: true, reason: 'terminated', escalated: false, survivors: [] }
    }
  }

  // Custody is re-proven right before escalating: a table we can no longer read, or a group that
  // no longer holds anything we recorded, is not a target for SIGKILL. Unknown is reported as
  // unknown (survivors: null), never as an empty, successful teardown.
  const before = classifyTeardownTarget(pgid, deps)
  if (!before.ok) {
    if (before.reason === 'already_exited') return { signalled: true, reason: 'terminated', escalated: false, survivors: [] }
    return { signalled: true, reason: 'closure_unknown', escalated: false, custody: before.reason, survivors: null }
  }
  deps.signalGroup(pgid, 'SIGKILL')
  const after = listProcessGroupMembers(pgid, deps)
  if (!after.readable) return { signalled: true, reason: 'closure_unknown', escalated: true, survivors: null }
  return { signalled: true, reason: 'killed', escalated: true, survivors: after.pids }
}

/** One teardown per run, however many paths ask for it. */
export function createIdempotentDrain(run) {
  let pending = null
  return (reason) => {
    if (!pending) pending = Promise.resolve(run(reason))
    return pending
  }
}
