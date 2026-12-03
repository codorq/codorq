#!/usr/bin/env node
/**
 * Test runner wrapper that owns the process tree it starts.
 *
 * A real run left `npm run test:focused` and its child test file alive for hours after the 60s
 * timeout, plus dozens of helper servers the tests had forked. Nothing in the runner is responsible
 * for that tree, so cleanup depended on someone noticing and killing it by hand. This wrapper makes
 * it mechanical: the run is spawned into its own process group, and every path out - normal exit,
 * a wedged run, Ctrl-C, SIGTERM, or this process going away - drains that group and nothing else.
 *
 * The wrapper never inspects what the descendants are. Process-group ownership is the whole
 * safety argument: the shared runtime, dev servers and other agents' suites are in other groups.
 *
 * It also supervises resources from outside the child (scripts/lib/test-resource-supervision.mjs)
 * and admits at most one top-level campaign per host by default through a shared lease
 * (scripts/lib/test-campaign-lease.mjs). A wrapper started inside a supervised campaign is refused:
 * its own process group would sit outside the campaign's accounting. Commands that do not go
 * through this wrapper are not controlled.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createIdempotentDrain, drainProcessGroup, listProcessGroupMembers, runProbe, DEFAULT_GRACE_MS } from './lib/process-tree-teardown.mjs'
import {
  closureIsVerified,
  createSupervisionState,
  describeCommand,
  evaluateResourceSample,
  readHostMemory,
  resourceStopDiagnostic,
  resolveSupervisionLimits,
  sampleProcessGroup,
  supervisedExitStatus
} from './lib/test-resource-supervision.mjs'
import {
  acquireCampaignLease,
  isProcessAlive,
  pruneRoutineReceipts,
  recordLeaseGroup,
  refusalLines,
  releaseCampaignLease,
  resolveCampaignConfig,
  writeReceiptFile
} from './lib/test-campaign-lease.mjs'

const args = process.argv.slice(2)
if (args.length === 0) {
  process.stderr.write('run-tests: expected node --test arguments\n')
  process.exit(2)
}

const REFUSED_EXIT = 3
const RESOURCE_ABORT_EXIT = 70
const CAMPAIGN_BUSY_EXIT = 75
const MAX_RECEIPT_SAMPLES = 120
const MAX_ROUTINE_RECEIPTS_PER_KEY = 20
const BUSY_REASONS = new Set(['campaign_active', 'admission_in_progress'])

const runId = randomUUID()
const startedAt = new Date().toISOString()
const command = describeCommand(args)
const label = (value) => (typeof value === 'string' && /^[\w.:-]{1,80}$/.test(value) ? value : null)

let limits
let campaign
try {
  limits = resolveSupervisionLimits(process.env)
  campaign = resolveCampaignConfig(process.env, { homeDir: homedir(), reserveMb: limits.maxRssMb, hostReserveMb: limits.hostReserveMb })
} catch (error) {
  process.stderr.write(`run-tests: ${error.message}\n`)
  process.exit(2)
}

const probeDeps = { spawnSync }
const hostDeps = { platform: process.platform, spawnSync, readFile: (path) => fs.readFileSync(path, 'utf-8') }
const fileDeps = { fs, uid: process.getuid() }
const isAlive = (pid) => isProcessAlive(pid, { kill: (target, signal) => process.kill(target, signal) })
// Same normalization as the process table, so a start time reads identically from either probe.
const processBirth = (pid) => {
  const value = runProbe(probeDeps, 'ps', ['-o', 'lstart=', '-p', String(pid)])?.trim().split(/\s+/).join(' ')
  return value || null
}

const receipt = {
  format: 2,
  runId,
  taskId: label(process.env.CODORQ_TASK_ID),
  candidate: label(process.env.CODORQ_CANDIDATE),
  cwd: process.cwd(),
  command,
  wrapperPid: process.pid,
  startedAt,
  limits,
  campaign: { dir: campaign.dir, slots: campaign.slots, reserveMb: campaign.reserveMb, hostReserveMb: campaign.hostReserveMb },
  samples: []
}
// Routine receipts are pruned only among those of the same checkout and task.
receipt.retentionKey = createHash('sha256').update(`${receipt.cwd}\0${receipt.taskId ?? ''}`).digest('hex').slice(0, 32)

/** Write the receipt once. Returns whether it is on disk; the caller decides what a failure means. */
function writeReceipt(extra) {
  Object.assign(receipt, extra, { endedAt: new Date().toISOString() })
  try {
    const dir = join(campaign.dir, 'receipts')
    writeReceiptFile(dir, runId, receipt, fileDeps)
    pruneRoutineReceipts(dir, MAX_ROUTINE_RECEIPTS_PER_KEY, receipt.retentionKey, fileDeps)
    return true
  } catch (error) {
    process.stderr.write(`run-tests: could not write the run receipt: ${error?.message || error}\n`)
    return false
  }
}

function refuse(code, reason, detail = {}) {
  process.stderr.write(`run-tests: refused before launch: ${reason}${detail.message ? ` (${detail.message})` : ''}\n`)
  writeReceipt({ outcome: 'refused', reason, routine: BUSY_REASONS.has(reason), ...detail })
  process.exit(code)
}

// A wrapper inside a supervised campaign would start its own detached group outside that campaign's
// sampling, drain and reservation, so nesting is refused rather than trusted or joined.
if (process.env.CODORQ_TEST_CAMPAIGN_RUN_ID) refuse(REFUSED_EXIT, 'nested_campaign_refused')

// Unobserved runs are refused rather than started: no host reading means no early stop. A run only
// starts under normal pressure; one that is already elevated has no margin left to observe in.
const hostAtStart = readHostMemory(hostDeps)
if (!hostAtStart.readable) refuse(REFUSED_EXIT, 'host_memory_unreadable', { message: hostAtStart.reason })
if (hostAtStart.level !== 'normal') refuse(REFUSED_EXIT, `host_pressure_${hostAtStart.level}`)
if (!sampleProcessGroup(process.pid, probeDeps).readable) refuse(REFUSED_EXIT, 'process_table_unreadable')

const ownBirth = processBirth(process.pid)
if (ownBirth === null) refuse(REFUSED_EXIT, 'own_birth_unreadable')
const admission = acquireCampaignLease(campaign, {
  runId,
  pid: process.pid,
  birth: ownBirth,
  hostname: hostname(),
  cwd: process.cwd(),
  taskId: receipt.taskId,
  command: command.args,
  acquiredAt: startedAt
}, {
  ...fileDeps,
  isAlive,
  processBirth,
  groupMembers: (pgid) => listProcessGroupMembers(pgid, probeDeps),
  headroomMb: () => {
    const host = readHostMemory(hostDeps)
    return host.readable ? host.headroomMb : Number.NaN
  }
})
if (!admission.ok) {
  for (const line of refusalLines(admission)) process.stderr.write(`run-tests: ${line}\n`)
  refuse(BUSY_REASONS.has(admission.reason) ? CAMPAIGN_BUSY_EXIT : REFUSED_EXIT, admission.reason, {
    message: admission.detail,
    holders: admission.holders,
    reclaimed: admission.reclaimed,
    headroomMb: admission.headroomMb,
    requiredMb: admission.requiredMb
  })
}
if (admission.lockReleaseFailed) {
  process.stderr.write(`run-tests: admitted, but the admission lock could not be removed (${admission.lockReleaseFailed}); later admissions will report it\n`)
}
const acquired = admission
receipt.lease = { slot: acquired.slot, reclaimed: acquired.reclaimed, headroomMb: acquired.headroomMb, requiredMb: acquired.requiredMb }

const graceMs = Number(process.env.CODORQ_TEST_TEARDOWN_GRACE_MS || DEFAULT_GRACE_MS)
const testTimeoutMs = Number(args.find((arg) => arg.startsWith('--test-timeout='))?.split('=')[1] || 60000)
// A wedged run emits nothing while a healthy one keeps reporting results, and the runner's own
// per-test timeout bounds how long a working test may stay silent. The multiple is deliberate
// slack rather than arithmetic: on a loaded machine a legitimate file has been observed taking
// many minutes of wall time for a 60s budget, and killing a working run would be a far worse
// failure than reaping a wedged one a couple of minutes later. Hours is what this replaces.
const STALL_TIMEOUT_MULTIPLE = 3
const MIN_STALL_MS = 180_000
const stallMs = Number(process.env.CODORQ_TEST_STALL_MS) ||
  Math.max(testTimeoutMs * STALL_TIMEOUT_MULTIPLE + graceMs, MIN_STALL_MS)

const canonicalRealpath = (target) => {
  try { return fs.realpathSync(target) } catch { return resolve(target) }
}
const tempRoot = canonicalRealpath(tmpdir())
const realCodorqHome = canonicalRealpath(join(homedir(), '.codorq'))
const repoRootReal = canonicalRealpath(process.cwd())
const isolatedCodorqDir = join(tempRoot, 'codorq-test-fixtures', `run-${runId}-codorq`)
const envCodorqDir = process.env.CODORQ_DIR ? canonicalRealpath(process.env.CODORQ_DIR) : ''
const inTempRoot = Boolean(envCodorqDir && (envCodorqDir.startsWith(`${tempRoot}/`) || envCodorqDir === tempRoot))
const aliasesLiveState = envCodorqDir === realCodorqHome || envCodorqDir === repoRootReal || envCodorqDir.startsWith(`${repoRootReal}/`)
const shouldIsolateCodorqDir = !inTempRoot || aliasesLiveState
if (shouldIsolateCodorqDir) {
  fs.mkdirSync(isolatedCodorqDir, { recursive: true })
  process.on('exit', () => {
    try { fs.rmSync(isolatedCodorqDir, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
  })
}
const childCodorqDir = shouldIsolateCodorqDir ? isolatedCodorqDir : envCodorqDir

const childEnv = {
  ...process.env,
  // Keep os.tmpdir() and isolated data paths on the same physical ancestry.
  // Credential fixtures reject symlink ancestors, including macOS's /var alias.
  TMPDIR: tempRoot,
  TMP: tempRoot,
  TEMP: tempRoot,
  CODORQ_DIR: childCodorqDir,
  CODORQ_DATA_DIR: childCodorqDir,
  CODORQ_TEST_CAMPAIGN_RUN_ID: runId
}
if (process.env.CODORQ_CHANNEL_STATE_DIR) {
  const envChannelReal = canonicalRealpath(process.env.CODORQ_CHANNEL_STATE_DIR)
  const channelInTemp = envChannelReal.startsWith(`${tempRoot}/`) || envChannelReal === tempRoot
  const channelAliasesLive = envChannelReal === realCodorqHome || envChannelReal.startsWith(`${realCodorqHome}/`) || envChannelReal === repoRootReal || envChannelReal.startsWith(`${repoRootReal}/`)
  if (!channelInTemp || channelAliasesLive) {
    delete childEnv.CODORQ_CHANNEL_STATE_DIR
  }
}

// The wrapper is transparent: it adds no flags of its own, so the runner configuration stays
// visible in package.json where the config guard reads it.
const child = spawn(process.execPath, args, {
  stdio: ['inherit', 'pipe', 'pipe'],
  detached: true,
  env: childEnv
})
const pgid = child.pid
receipt.pgid = pgid ?? null

// Members are recorded only while the leader is unreaped: its pid then still holds the group id, so
// every member listed in that group is ours. Node reaps the leader only from the event loop, so a
// check made right after a synchronous listing covers the listing too. Once the leader is reaped
// nothing new is adopted, and teardown needs a member whose pid and start time match a record.
const recordedMembers = new Map()
const leaderUnreaped = () => child.exitCode === null && child.signalCode === null
const recordMembers = (members) => {
  if (!leaderUnreaped()) return
  for (const { pid, birth } of members) recordedMembers.set(pid, birth)
}

const drain = createIdempotentDrain(async (reason) => {
  const current = listProcessGroupMembers(pgid, probeDeps)
  if (current.readable) recordMembers(current.members)
  const result = await drainProcessGroup(pgid, {
    ...probeDeps,
    now: () => Date.now(),
    sleep: (ms) => sleep(ms),
    signalGroup: (group, signal) => { try { process.kill(-group, signal) } catch { /* already gone */ } },
    ownPgid: process.pid,
    recordedMembers,
    graceMs
  })
  if (result.signalled) {
    process.stderr.write(`run-tests: drained owned test process group ${pgid} (${reason}, ${result.reason})\n`)
  }
  if (result.survivors?.length) {
    process.stderr.write(`run-tests: process group ${pgid} still has ${result.survivors.length} member(s) after SIGKILL\n`)
  }
  if (result.survivors === null) {
    process.stderr.write(`run-tests: closure of process group ${pgid} could not be verified (${result.custody || result.reason})\n`)
  }
  return result
})

let leaseRecordFailed = false
if (Number.isInteger(pgid)) {
  const atSpawn = listProcessGroupMembers(pgid, probeDeps)
  if (atSpawn.readable) recordMembers(atSpawn.members)
  try {
    recordLeaseGroup(acquired, pgid, fileDeps)
  } catch (error) {
    // A lease that never names its group cannot be reclaimed safely later, so the run stops now
    // while the group is still provably ours.
    leaseRecordFailed = true
    process.stderr.write(`run-tests: could not record the process group in the campaign lease (${error?.message || error}); stopping the run\n`)
  }
}

let supervision = createSupervisionState(Date.now())
let resourceStop = null
function stopForResource(reason) {
  if (resourceStop) return
  resourceStop = reason
  clearInterval(monitor)
  process.stderr.write(`run-tests: resource limit reached (${reason}); stopping the owned test process group\n`)
  process.stderr.write(`run-tests: resource-stop ${JSON.stringify(resourceStopDiagnostic(reason, supervision, limits, receipt.samples.at(-1)))}\n`)
  void drain(`resource:${reason}`)
}
const monitor = setInterval(() => {
  if (resourceStop) return
  const group = sampleProcessGroup(pgid, probeDeps)
  if (group.readable) recordMembers(group.members)
  const host = readHostMemory(hostDeps)
  const result = evaluateResourceSample(supervision, group, host, limits, Date.now())
  supervision = result.state
  receipt.samples.push({ at: new Date().toISOString(), processes: group.count, rssMb: Math.round(group.rssKb / 1024), level: host.level ?? null, headroomMb: host.headroomMb ?? null })
  if (receipt.samples.length > MAX_RECEIPT_SAMPLES) receipt.samples.shift()
  if (result.stop) stopForResource(result.stop)
}, limits.sampleMs)
monitor.unref()

// Every exit path drains first, then settles once: the lease is released only when the owned group
// is verified empty, so a run that could not prove closure keeps the host serialized. A passing
// child exits zero only when closure, the lease release and the receipt are all verified.
let settledStatus = null
const settle = (drainResult, status, reason) => {
  if (settledStatus !== null) return settledStatus
  clearInterval(monitor)
  const after = Number.isInteger(pgid) ? listProcessGroupMembers(pgid, probeDeps) : { readable: true, pids: [] }
  const closureVerified = closureIsVerified(drainResult, after)
  let leaseRelease = { released: false, reason: 'closure_unverified' }
  if (closureVerified) {
    try {
      leaseRelease = releaseCampaignLease(acquired, fileDeps)
    } catch (error) {
      leaseRelease = { released: false, reason: `release_failed:${error?.code || 'error'}` }
    }
  }
  if (!leaseRelease.released) {
    process.stderr.write(`run-tests: campaign lease kept (${leaseRelease.reason}); another campaign stays refused until it is resolved\n`)
  }
  const evidence = { closureVerified: closureVerified && !leaseRecordFailed, leaseSettled: leaseRelease.released }
  const exitStatus = supervisedExitStatus(status, { ...evidence, receiptWritten: true })
  const outcome = resourceStop ? 'resource_abort' : stalled ? 'stalled' : leaseRecordFailed ? 'lease_record_failed' : 'completed'
  const written = writeReceipt({
    outcome,
    reason,
    resourceStop,
    exitStatus,
    childStatus: status,
    routine: outcome === 'completed' && exitStatus === 0,
    peak: { rssMb: supervision.peakRssMb, processes: supervision.peakProcesses, samples: supervision.samples },
    drain: drainResult ? { reason: drainResult.reason, signalled: drainResult.signalled, survivors: drainResult.survivors } : null,
    closureVerified,
    leaseRelease
  })
  settledStatus = supervisedExitStatus(status, { ...evidence, receiptWritten: written })
  return settledStatus
}

if (leaseRecordFailed) {
  void drain('lease-record-failed').then((result) => process.exit(settle(result, REFUSED_EXIT, 'lease-record-failed')))
}

// Child output is forwarded, never stored. A slow consumer pauses the child's stream instead of
// growing the wrapper's buffers; while paused, no output arrives, so the stall watchdog still bounds
// a consumer that never drains. Total output is bounded too: past the limit nothing more is
// forwarded and the run is stopped as a resource abort.
const maxOutputBytes = limits.maxOutputMb * 1024 * 1024
let forwardedBytes = 0
let lastOutputAt = Date.now()
const passThrough = (source, sink) => {
  source.on('data', (chunk) => {
    lastOutputAt = Date.now()
    forwardedBytes += chunk.length
    if (forwardedBytes > maxOutputBytes) {
      stopForResource('output_limit')
      return
    }
    if (!sink.write(chunk)) {
      source.pause()
      sink.once('drain', () => source.resume())
    }
  })
}
passThrough(child.stdout, process.stdout)
passThrough(child.stderr, process.stderr)

let stalled = false
const stallTimer = setInterval(() => {
  if (Date.now() - lastOutputAt < stallMs) return
  stalled = true
  clearInterval(stallTimer)
  process.stderr.write(`run-tests: no test output for ${stallMs}ms; tearing down the wedged run\n`)
  void drain('stalled')
}, Math.max(250, Math.floor(stallMs / 4)))
stallTimer.unref()

// Exit codes follow the shell convention so a caller sees the same reason it would without this
// wrapper: the child's own code, or 128 plus the signal number when it was killed.
const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 }
// Teardown kills the child, so the child's own exit races the signal that started it. Ordering
// settles that: every path awaits the one shared drain promise, and callbacks run in the order they
// were attached, so the handler that started teardown reports first. The signal cases below pin
// that, which is why no extra state is kept here.
const exitFor = (code, signal) => {
  if (resourceStop) return RESOURCE_ABORT_EXIT
  if (stalled) return 1
  if (signal) return 128 + (SIGNAL_NUMBERS[signal] ?? 0)
  return code ?? 0
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    const status = 128 + (SIGNAL_NUMBERS[signal] ?? 0)
    void drain(signal).then((result) => process.exit(settle(result, status, signal)))
  })
}
// Covers the paths that never reach the exit handler above: the wrapper itself failing, and the
// session going away.
process.on('uncaughtException', (error) => {
  process.stderr.write(`run-tests: ${error?.stack || error}\n`)
  void drain('uncaught').then((result) => process.exit(settle(result, 1, 'uncaught')))
})

child.on('error', (error) => {
  process.stderr.write(`run-tests: failed to start test runner: ${error?.message || error}\n`)
  void drain('spawn-error').then((result) => process.exit(settle(result, 1, 'spawn-error')))
})

child.on('exit', (code, signal) => {
  clearInterval(stallTimer)
  const status = exitFor(code, signal)
  // Descendants outlive the runner that forked them; that is the leak. Drain before reporting, and
  // keep the original exit reason, except that a passing run whose supervision evidence was not
  // verified exits SUPERVISION_FAILURE_EXIT instead of zero.
  void drain('child-exit').then((result) => process.exit(settle(result, status, 'child-exit')))
})
