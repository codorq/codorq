/**
 * Host-wide admission for wrapped test campaigns.
 *
 * Every participating checkout uses one shared lease directory, by default ~/.codorq/test-campaigns,
 * so a per-repository lock cannot let two worktrees or workspaces load the host at once. The whole
 * admission - inventory of every lease in the directory, reclaim, headroom check and publication -
 * runs under one exclusive admission lock, so two callers can never both see room and both take it,
 * whatever slot policy each of them uses. By default there is one slot; more are opt-in. Every
 * admission, the first one included, needs measured headroom that covers the preserved host
 * reserve, the reserves of every live lease and this run's own reserve.
 *
 * A lease is born `launching` and becomes `active` once its process group is recorded. It is
 * reclaimed only when its owner is provably gone (ESRCH, or a live pid whose start time differs from
 * the recorded one), it is `active`, and its recorded process group has no members. A `launching`
 * lease of a gone owner may have left a child behind that nothing can identify, so it is held, as is
 * anything that cannot be read, parsed or proven. A stale admission lock is never taken over: the
 * lock lives for milliseconds, so one left behind means a crashed admission, and it is reported for
 * an operator to remove. Nothing here signals a process, and the only files removed are a stale
 * lease under the admission lock, this run's own lease and lock, and this user's routine receipts.
 */

import { join } from 'node:path'

export const DEFAULT_SLOTS = 1
const MAX_SLOTS = 16
const ADMISSION_LOCK = 'admission.lock'
const LEASE_NAME = /^slot-(\d{1,2})\.json$/
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const RECEIPT_NAME = /^run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/
// Leases and locks are a few hundred bytes and receipts a few dozen KiB; anything larger is not ours.
const MAX_JSON_BYTES = 256 * 1024

export function isRunId(value) {
  return typeof value === 'string' && RUN_ID.test(value)
}

/**
 * Lease policy. The campaign reserve must cover the run's own RSS limit, since that is what the
 * supervisor lets it use; the host reserve comes from the supervision limits.
 */
export function resolveCampaignConfig(env, defaults) {
  const slots = env.CODORQ_TEST_CAMPAIGN_SLOTS ? Number(env.CODORQ_TEST_CAMPAIGN_SLOTS) : DEFAULT_SLOTS
  const reserveMb = env.CODORQ_TEST_CAMPAIGN_RESERVE_MB ? Number(env.CODORQ_TEST_CAMPAIGN_RESERVE_MB) : defaults.reserveMb
  if (!Number.isSafeInteger(slots) || slots < 1 || slots > MAX_SLOTS) throw new Error(`CODORQ_TEST_CAMPAIGN_SLOTS must be an integer from 1 to ${MAX_SLOTS}`)
  if (!Number.isSafeInteger(reserveMb) || reserveMb < defaults.reserveMb) {
    throw new Error(`CODORQ_TEST_CAMPAIGN_RESERVE_MB must be an integer of at least the RSS limit (${defaults.reserveMb} MiB)`)
  }
  const dir = env.CODORQ_TEST_CAMPAIGN_DIR || join(defaults.homeDir, '.codorq', 'test-campaigns')
  return { dir, slots, reserveMb, hostReserveMb: defaults.hostReserveMb }
}

/** Only ESRCH proves a pid is gone; EPERM or any other answer means it may still be running. */
export function isProcessAlive(pid, deps) {
  try {
    deps.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

/**
 * Create the directory if needed, then require it to be private to this user: a real directory, not
 * a symlink and not reached through one, owned by this uid, with no group or other access. Returns
 * null or the problem.
 */
export function privateDirProblem(path, deps) {
  try {
    deps.fs.mkdirSync(path, { recursive: true, mode: 0o700 })
    const stat = deps.fs.lstatSync(path)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return 'not_a_directory'
    if (deps.fs.realpathSync(path) !== path) return 'symlinked_path'
    if (stat.uid !== deps.uid) return 'foreign_owner'
    if ((stat.mode & 0o077) !== 0) return 'not_private'
    return null
  } catch (error) {
    return `unusable:${error?.code || 'error'}`
  }
}

/**
 * Parse one small JSON file this run could have written: opened without following a symlink and
 * without blocking (a FIFO cannot stall the wrapper), then accepted only as a single-link regular
 * file owned by this uid, private, and within MAX_JSON_BYTES before anything is allocated for it.
 * Anything else is null.
 */
function readJson(deps, path) {
  let fd
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = deps.fs.constants
    fd = deps.fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    const stat = deps.fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== deps.uid || (stat.mode & 0o077) !== 0) return null
    if (stat.size > MAX_JSON_BYTES) return null
    const buffer = Buffer.alloc(stat.size)
    const length = deps.fs.readSync(fd, buffer, 0, stat.size, 0)
    return JSON.parse(buffer.toString('utf-8', 0, length))
  } catch {
    return null
  } finally {
    if (fd !== undefined) deps.fs.closeSync(fd)
  }
}

/** Exclusive create: fails on any existing entry, symlinks included, and never follows one. */
function tryCreate(deps, path, value) {
  let fd
  try {
    fd = deps.fs.openSync(path, 'wx', 0o600)
  } catch (error) {
    if (error?.code === 'EEXIST') return false
    throw error
  }
  try {
    deps.fs.writeSync(fd, JSON.stringify(value) + '\n')
  } catch (error) {
    // The file is ours alone, created a moment ago; a partial one would otherwise be held forever.
    deps.fs.closeSync(fd)
    fd = undefined
    deps.fs.unlinkSync(path)
    throw error
  } finally {
    if (fd !== undefined) deps.fs.closeSync(fd)
  }
  return true
}

function validLease(value) {
  if (value?.format !== 2 || !isRunId(value.runId)) return false
  if (!Number.isSafeInteger(value.pid) || value.pid <= 1 || typeof value.birth !== 'string' || value.birth === '') return false
  if (!Number.isSafeInteger(value.reservedMb) || value.reservedMb <= 0) return false
  if (value.state === 'launching') return value.pgid === null
  return value.state === 'active' && Number.isSafeInteger(value.pgid) && value.pgid > 1
}

function readLease(deps, path) {
  const value = readJson(deps, path)
  return validLease(value) ? value : null
}

/** Whether the recorded owner is provably gone, still running, or unknown. */
function ownerState(record, deps) {
  if (!deps.isAlive(record.pid)) return 'gone'
  const birth = deps.processBirth(record.pid)
  if (birth === null) return 'unknown'
  return birth === record.birth ? 'running' : 'reused'
}

/**
 * held: owner may still be running, a launched child cannot be ruled out, or the evidence is
 * unreadable. stale: owner is provably gone and its recorded process group is empty.
 */
export function classifyLease(lease, deps) {
  if (!lease) return { state: 'held', reason: 'lease_unreadable' }
  const owner = ownerState(lease, deps)
  if (owner === 'unknown') return { state: 'held', reason: 'owner_birth_unreadable' }
  if (owner === 'running') return { state: 'held', reason: 'owner_running' }
  if (lease.state !== 'active') return { state: 'held', reason: 'launch_uncertain' }
  const members = deps.groupMembers(lease.pgid)
  if (!members.readable) return { state: 'held', reason: 'group_unreadable' }
  if (members.pids.length > 0) return { state: 'held', reason: 'group_members_remain' }
  return { state: 'stale', reason: owner === 'gone' ? 'owner_exited' : 'owner_pid_reused' }
}

function publicHolder(slot, lease, reason) {
  return {
    slot,
    reason,
    runId: lease?.runId ?? null,
    pid: lease?.pid ?? null,
    taskId: lease?.taskId ?? null,
    cwd: lease?.cwd ?? null,
    acquiredAt: lease?.acquiredAt ?? null
  }
}

function takeAdmissionLock(config, identity, deps) {
  const path = join(config.dir, ADMISSION_LOCK)
  const record = { format: 1, runId: identity.runId, pid: identity.pid, birth: identity.birth, at: identity.acquiredAt }
  if (tryCreate(deps, path, record)) return { ok: true, path }
  const current = readJson(deps, path)
  const known = isRunId(current?.runId) && Number.isSafeInteger(current?.pid) && current.pid > 1 && typeof current?.birth === 'string'
  const owner = known ? ownerState(current, deps) : null
  const reason = owner === null ? 'admission_lock_unreadable'
    : owner === 'gone' || owner === 'reused' ? 'admission_lock_stale' : 'admission_in_progress'
  return { ok: false, reason, lock: { path, runId: current?.runId ?? null, pid: current?.pid ?? null } }
}

function releaseAdmissionLock(deps, path, runId) {
  if (readJson(deps, path)?.runId === runId) deps.fs.unlinkSync(path)
}

function admit(config, identity, deps) {
  const holders = []
  const reclaimed = []
  const taken = new Set()
  let liveReservedMb = 0
  // Every lease in the directory counts, whatever slot policy wrote it.
  for (const name of deps.fs.readdirSync(config.dir).sort()) {
    const match = LEASE_NAME.exec(name)
    if (!match) continue
    const slot = Number(match[1])
    const path = join(config.dir, name)
    const existing = readLease(deps, path)
    const verdict = classifyLease(existing, deps)
    if (verdict.state === 'stale') {
      // Admission is serialized and a stale owner is gone, so nothing can replace this file between
      // the verdict and its removal.
      deps.fs.unlinkSync(path)
      reclaimed.push({ ...publicHolder(slot, existing, verdict.reason), pgid: existing.pgid })
      continue
    }
    holders.push(publicHolder(slot, existing, verdict.reason))
    taken.add(slot)
    // An unreadable lease reserves at least what this run would.
    liveReservedMb += Math.max(existing?.reservedMb ?? 0, config.reserveMb)
  }
  if (holders.length >= config.slots) return { ok: false, reason: 'campaign_active', holders, reclaimed }
  const headroomMb = deps.headroomMb()
  if (!Number.isFinite(headroomMb)) return { ok: false, reason: 'headroom_unreadable', holders, reclaimed }
  const requiredMb = config.hostReserveMb + liveReservedMb + config.reserveMb
  if (headroomMb < requiredMb) {
    return { ok: false, reason: 'insufficient_headroom', headroomMb, requiredMb, liveReservedMb, holders, reclaimed }
  }
  const lease = { format: 2, ...identity, state: 'launching', reservedMb: config.reserveMb, pgid: null }
  for (let slot = 0; slot < MAX_SLOTS; slot += 1) {
    if (taken.has(slot)) continue
    const path = join(config.dir, `slot-${slot}.json`)
    if (tryCreate(deps, path, lease)) return { ok: true, slot, path, lease, reclaimed, headroomMb, requiredMb }
  }
  return { ok: false, reason: 'campaign_active', holders, reclaimed }
}

/**
 * Take one campaign slot. Returns { ok, slot, path, lease, reclaimed[] } or { ok:false, reason,
 * holders[], reclaimed[] }. Never waits or retries, and never throws: an unexpected filesystem error
 * is a refusal of the same shape, so the caller can always report and exit.
 */
export function acquireCampaignLease(config, identity, deps) {
  const refusal = (reason, extra = {}) => ({ ok: false, reason, holders: [], reclaimed: [], ...extra })
  try {
    const problem = privateDirProblem(config.dir, deps)
    if (problem) return refusal('campaign_dir_unsafe', { detail: problem })
    const lock = takeAdmissionLock(config, identity, deps)
    if (!lock.ok) return refusal(lock.reason, { lock: lock.lock })
    let result
    try {
      result = admit(config, identity, deps)
    } catch (error) {
      result = refusal('admission_failed', { detail: error?.code || 'error' })
    }
    try {
      releaseAdmissionLock(deps, lock.path, identity.runId)
    } catch (error) {
      result = { ...result, lockReleaseFailed: error?.code || 'error' }
    }
    return result
  } catch (error) {
    return refusal('admission_failed', { detail: error?.code || 'error' })
  }
}

/** Human-readable lines for a refused admission; every refusal shape is accepted. */
export function refusalLines(admission) {
  const lines = (admission.holders ?? []).map((holder) =>
    `campaign slot ${holder.slot} held by run ${holder.runId} (pid ${holder.pid}, ${holder.reason}, task ${holder.taskId ?? 'unknown'})`)
  if (admission.lock) lines.push(`admission lock ${admission.lock.path} held by run ${admission.lock.runId} (pid ${admission.lock.pid})`)
  if (admission.reason === 'admission_lock_stale') {
    lines.push('its owner is gone mid-admission; remove that file once you have confirmed no wrapper is running')
  }
  if (admission.reason === 'insufficient_headroom') {
    lines.push(`host headroom ${admission.headroomMb} MiB is below the required ${admission.requiredMb} MiB`)
  }
  return lines
}

/** Record the owned process group once it exists; the lease becomes active only then. */
export function recordLeaseGroup(acquired, pgid, deps) {
  const next = { ...acquired.lease, state: 'active', pgid }
  const tmp = `${acquired.path}.tmp-${acquired.lease.runId}`
  if (!tryCreate(deps, tmp, next)) throw new Error('lease update file already exists')
  deps.fs.renameSync(tmp, acquired.path)
  acquired.lease = next
}

/** Remove this run's own lease only. A lease that no longer carries our runId is left alone. */
export function releaseCampaignLease(acquired, deps) {
  const current = readLease(deps, acquired.path)
  if (!current || current.runId !== acquired.lease.runId) return { released: false, reason: 'not_own_lease' }
  deps.fs.unlinkSync(acquired.path)
  return { released: true }
}

/** Write this run's receipt once, exclusively, into the private receipts directory. */
export function writeReceiptFile(dir, runId, receipt, deps) {
  const problem = privateDirProblem(dir, deps)
  if (problem) throw new Error(`receipt directory is unsafe (${problem})`)
  if (!tryCreate(deps, join(dir, `run-${runId}.json`), receipt)) throw new Error('receipt already exists')
}

/**
 * Keep the newest `keep` routine receipts (passing runs and busy refusals) of one retention key, the
 * checkout and task that wrote them. Receipts of any other checkout or task, and failure evidence,
 * are never pruned; only regular files owned by this user with a run receipt name are considered.
 */
export function pruneRoutineReceipts(dir, keep, retentionKey, deps) {
  const routine = []
  for (const name of deps.fs.readdirSync(dir)) {
    if (!RECEIPT_NAME.test(name)) continue
    const path = join(dir, name)
    const stat = deps.fs.lstatSync(path)
    if (!stat.isFile() || stat.uid !== deps.uid) continue
    const receipt = readJson(deps, path)
    if (receipt?.routine !== true || receipt.retentionKey !== retentionKey) continue
    routine.push({ path, mtimeMs: stat.mtimeMs })
  }
  routine.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const removed = routine.slice(keep)
  for (const old of removed) deps.fs.unlinkSync(old.path)
  return removed.length
}
