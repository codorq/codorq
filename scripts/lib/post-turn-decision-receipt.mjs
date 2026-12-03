import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// A fixed number of exclusive slots avoids overwrites, unbounded growth and collisions with
// channel-state *.json files. A full or unsafe directory drops diagnostics, never presence.
const allowed = {
  resolution: ['not_observed', 'skipped_explicit_warm', 'skipped_missing_context', 'error', 'no_result', 'owner_returned'],
  retryResolution: ['not_observed', 'skipped_explicit_warm', 'skipped_missing_context', 'error', 'no_result', 'owner_returned'],
  warmSource: ['unknown', 'explicit', 'agent_hint', 'pane', 'cache', 'terminal_state', 'none'],
  registration: ['not_attempted', 'skipped_owner_returned', 'refused_no_owner', 'attempted_unknown', 'attempted_exit_zero', 'attempted_failure'],
  creation: ['unknown'], sessionMatch: ['unknown'], processEvidence: ['verified', 'unknown']
}

function privateDirectory(path, mask = 0o077) {
  const s = lstatSync(path)
  return s.isDirectory() && !s.isSymbolicLink() && s.uid === process.getuid() && (s.mode & mask) === 0
}

export function writePostTurnDecision(stateDir, input) {
  let fd
  try {
    if (typeof process.getuid !== 'function' || !privateDirectory(stateDir, 0o022)) return false
    const dir = join(stateDir, 'post-turn-decisions')
    try { mkdirSync(dir, { mode: 0o700 }) } catch (e) { if (e?.code !== 'EEXIST') return false }
    if (!privateDirectory(dir)) return false
    const record = { version: 1, source: 'post-response' }
    for (const [key, values] of Object.entries(allowed)) {
      record[key] = values.includes(input?.[key]) ? input[key] : 'unknown'
    }
    // Only tightly constrained correlation IDs; never raw environment, errors, arguments or proof.
    record.sessionId = typeof input?.sessionId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.sessionId) ? input.sessionId : null
    record.pane = typeof input?.pane === 'string' && /^%[0-9]{1,8}$/.test(input.pane) ? input.pane : null
    const safeAgent = (id) => typeof id === 'string' && /^(codex|claude|antigravity|opencode)-[a-z0-9-]{1,72}-[0-9]{1,10}$/.test(id) ? id : null
    record.warmTarget = safeAgent(input?.warmTarget)
    record.returnedAgent = safeAgent(input?.returnedAgent)
    record.observedAt = new Date().toISOString()
    const data = JSON.stringify(record) + '\n'
    if (Buffer.byteLength(data) > 1024 || !constants.O_NOFOLLOW) return false
    for (let slot = 0; slot < 32; slot++) {
      try {
        fd = openSync(join(dir, `decision-${slot}.receipt`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
        const s = fstatSync(fd)
        if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid() || (s.mode & 0o777) !== 0o600) return false
        writeFileSync(fd, data)
        return true
      } catch (e) {
        if (e?.code !== 'EEXIST') return false
      } finally {
        if (fd !== undefined) { closeSync(fd); fd = undefined }
      }
    }
  } catch {
    // A diagnostic must not change registration behavior or expose errors.
  }
  return false
}
