// One deadline for the whole of SessionEnd, shared by every process on the path.
//
// Claude Code gives a SessionEnd hook a 1.5 second total budget unless the hook entry raises it,
// and cancels the hook when that runs out - which is what the operator saw as
// `SessionEnd hook ... failed: Hook cancelled`. Our end path could not fit: capture alone allowed a
// 4 second child, and the presence cleanup that runs after it issued unbounded spawnSync calls that
// could hang for as long as the runtime took to answer.
//
// So the installed hook entry declares a real timeout, and everything inside works to a deadline
// strictly shorter than it. The deadline is absolute and inherited through the environment, because
// the path spans two node processes and a shell: a per-process budget would let the second process
// start a fresh clock and overrun the total exactly when the first was slow.

import { spawnSync } from 'node:child_process'

/**
 * What we write into the Claude hook entry, in seconds. Generous enough that a healthy runtime is
 * never cut off, small enough that a wedged one does not hold the terminal.
 */
export const SESSION_END_HOOK_TIMEOUT_SECONDS = 10

/**
 * Our own total budget. Strictly shorter than the hook timeout so we always finish, log, and exit 0
 * ourselves rather than being cancelled - a cancelled hook reports a failure to the operator and
 * tells us nothing about which step was slow.
 */
export const SESSION_END_TOTAL_BUDGET_MS = 8000

/** No single child may eat the whole budget and leave nothing for cleanup. */
export const SESSION_END_CHILD_CAP_MS = 4000

/** Below this there is not enough time left to be worth starting another child. */
export const SESSION_END_MIN_SLICE_MS = 150

export const SESSION_END_DEADLINE_ENV = 'CODORQ_SESSION_END_DEADLINE_EPOCH_MS'

/**
 * The absolute deadline for this SessionEnd, creating one if this is the first process to ask.
 * Returns epoch milliseconds.
 */
export function resolveSessionEndDeadline(env = process.env, now = Date.now()) {
  const inherited = Number(env[SESSION_END_DEADLINE_ENV])
  if (Number.isFinite(inherited) && inherited > 0) return inherited
  return now + SESSION_END_TOTAL_BUDGET_MS
}

export function remainingBudgetMs(deadlineEpochMs, now = Date.now()) {
  return Math.max(0, deadlineEpochMs - now)
}

/**
 * The timeout for one child: whatever is left, capped so one slow call cannot consume the budget.
 * Returns 0 when there is too little left to bother, which callers treat as "skip and log".
 */
export function childTimeoutMs(deadlineEpochMs, now = Date.now(), cap = SESSION_END_CHILD_CAP_MS) {
  const remaining = remainingBudgetMs(deadlineEpochMs, now)
  if (remaining < SESSION_END_MIN_SLICE_MS) return 0
  return Math.min(remaining, cap)
}

/**
 * spawnSync with a deadline. Returns `{ skipped: true }` when no time is left, so a caller can log
 * that cleanup was deferred rather than silently doing nothing.
 *
 * SIGKILL rather than SIGTERM on expiry: this runs while the terminal is closing, and a child that
 * ignores or slowly handles SIGTERM would hold the budget it has already overrun. Whatever it was
 * doing is picked up by TTL reconciliation.
 */
export function runBounded(command, args, options = {}, deadlineEpochMs, now = Date.now()) {
  const timeout = childTimeoutMs(deadlineEpochMs, now, options.capMs)
  if (timeout <= 0) return { skipped: true, timedOut: false, status: null, stdout: '', stderr: '' }
  const { capMs, ...spawnOptions } = options
  const result = spawnSync(command, args, {
    encoding: 'utf-8',
    ...spawnOptions,
    timeout,
    killSignal: 'SIGKILL'
  })
  return {
    skipped: false,
    // spawnSync reports a killed child; ETIMEDOUT is how a timeout surfaces on this path.
    timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT') || result.signal === 'SIGKILL',
    status: result.status ?? null,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error
  }
}

/**
 * Exits the process cleanly when the deadline passes, so a hang anywhere - including in code that
 * never spawns a child - still ends in exit 0 rather than a cancelled hook. Unref'd so it never
 * keeps an otherwise finished process alive.
 */
export function armSessionEndWatchdog(deadlineEpochMs, onExpire, now = Date.now()) {
  const remaining = remainingBudgetMs(deadlineEpochMs, now)
  const timer = setTimeout(() => {
    try {
      onExpire?.()
    } catch {
      // Exiting matters more than logging why.
    }
    process.exit(0)
  }, remaining)
  timer.unref?.()
  return timer
}
