/**
 * Resource supervision for an owned test process group.
 *
 * The wrapper samples its own process group from outside the child: member count and summed RSS,
 * plus host memory pressure. A run that crosses an explicit limit, grows toward imminent budget
 * exhaustion, meets critical host pressure or eats into the preserved host reserve is stopped through
 * the existing ownership-scoped drain.
 *
 * This is cooperative sampling, not a sandbox. Descendants that leave the process group escape it,
 * a burst between two samples is not seen, and nothing here caps memory the way a container limit
 * does. Every function takes its effects as injected dependencies so the decisions are testable
 * without allocating memory or spawning processes.
 */

import { createHash } from 'node:crypto'
import { readProcessTable, runProbe } from './process-tree-teardown.mjs'

const MB = 1024 * 1024

// A passing run whose closure, lease release or receipt could not be verified exits with this
// instead of zero: unknown cleanup is never reported as success.
export const SUPERVISION_FAILURE_EXIT = 72

// Sample every second; more than 512 MiB across five seconds classifies sustained growth.
// A rising trend stops when its current rate would exhaust the RSS budget within ten seconds.
// The process and wall limits are generous ceilings for a
// whole suite; a narrow campaign should set its own lower values explicitly. The host reserve is
// the 12 GiB the envelope keeps for everything that is not the test campaign.
export const DEFAULT_LIMITS = Object.freeze({
  sampleMs: 1000,
  maxProcesses: 256,
  maxRssMb: 4096,
  maxWallMs: 60 * 60 * 1000,
  growthWindow: 6,
  growthMb: 512,
  projectionSeconds: 10,
  hostReserveMb: 12288,
  maxOutputMb: 256
})

const LIMIT_ENV = {
  sampleMs: 'CODORQ_TEST_SAMPLE_MS',
  maxProcesses: 'CODORQ_TEST_MAX_PROCESSES',
  maxRssMb: 'CODORQ_TEST_MAX_RSS_MB',
  maxWallMs: 'CODORQ_TEST_MAX_WALL_MS',
  growthWindow: 'CODORQ_TEST_GROWTH_WINDOW',
  growthMb: 'CODORQ_TEST_GROWTH_MB',
  projectionSeconds: 'CODORQ_TEST_PROJECTION_SECONDS',
  hostReserveMb: 'CODORQ_TEST_HOST_RESERVE_MB',
  maxOutputMb: 'CODORQ_TEST_MAX_OUTPUT_MB'
}

/** Explicit limits from the environment. An invalid value refuses the run instead of guessing. */
export function resolveSupervisionLimits(env = {}) {
  const limits = { ...DEFAULT_LIMITS }
  for (const [key, name] of Object.entries(LIMIT_ENV)) {
    const raw = env[name]
    if (raw === undefined || raw === '') continue
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer, got ${JSON.stringify(String(raw).slice(0, 40))}`)
    }
    limits[key] = value
  }
  if (limits.growthWindow < 2) throw new Error(`${LIMIT_ENV.growthWindow} must be at least 2`)
  return Object.freeze(limits)
}

/** Member count, summed RSS and member identities of one process group. Unreadable is never empty. */
export function sampleProcessGroup(pgid, deps) {
  const table = readProcessTable(deps)
  if (!table.readable) return { readable: false, count: 0, rssKb: 0, members: [] }
  const rows = table.rows.filter((row) => row.pgid === pgid)
  return {
    readable: true,
    count: rows.length,
    rssKb: rows.reduce((sum, row) => sum + row.rssKb, 0),
    members: rows.map(({ pid, birth }) => ({ pid, birth }))
  }
}

function parseMeminfo(text) {
  const values = {}
  for (const line of String(text).split('\n')) {
    const match = /^(\w+):\s+(\d+)\s+kB/.exec(line)
    if (match) values[match[1]] = Number(match[2]) * 1024
  }
  return values
}

// vm_stat counters that make up the macOS admission estimate. Each is a distinct page queue: vm_stat
// prints "Pages free" with speculative pages already subtracted, so the three do not overlap.
const VM_STAT_SPARE = ['Pages free', 'Pages speculative', 'Pages inactive']
const VM_STAT_PAGE_SIZES = new Set([4096, 16384])

/**
 * Page size and named counters from vm_stat. Every required counter must appear exactly once as a
 * nonnegative safe integer, and the page size must be one macOS uses; anything else is null.
 */
export function parseVmStat(text) {
  const lines = String(text).split('\n')
  const header = /^Mach Virtual Memory Statistics: \(page size of (\d+) bytes\)$/.exec(lines[0]?.trim() ?? '')
  const pageSize = header ? Number(header[1]) : Number.NaN
  if (!VM_STAT_PAGE_SIZES.has(pageSize)) return null
  const counters = {}
  for (const line of lines.slice(1)) {
    const match = /^"?([A-Za-z][A-Za-z -]*?)"?:\s+(\d+)\.?$/.exec(line.trim())
    if (!match || !VM_STAT_SPARE.includes(match[1])) continue
    if (match[1] in counters) return null
    const value = Number(match[2])
    if (!Number.isSafeInteger(value)) return null
    counters[match[1]] = value
  }
  return VM_STAT_SPARE.every((name) => name in counters) ? { pageSize, counters } : null
}

/**
 * Host memory pressure and an admission estimate of memory a new campaign can take. The pressure
 * level is only the alarm; the byte budget is separate. On Linux the budget is MemAvailable. On
 * macOS it is free plus speculative plus inactive pages from vm_stat: active, wired and
 * compressor-occupied pages are never counted as spare. Inactive pages are reclaimable, but an
 * anonymous one is reclaimed by compressing or swapping it, so this is an estimate, not guaranteed
 * allocatable memory; that is why admission keeps a 12 GiB reserve and the run is also sampled.
 * kern.memorystatus_level is not used: it counts active working sets as available. Unsupported
 * platforms and failed, malformed or implausible reads report readable:false; callers refuse.
 */
export function readHostMemory(deps) {
  const platform = deps.platform
  if (platform === 'linux') {
    let meminfo
    try { meminfo = parseMeminfo(deps.readFile('/proc/meminfo')) } catch { return { readable: false, reason: 'meminfo_unreadable' } }
    if (!meminfo.MemAvailable || !meminfo.MemTotal) return { readable: false, reason: 'meminfo_incomplete' }
    const ratio = meminfo.MemAvailable / meminfo.MemTotal
    const level = ratio < 0.05 ? 'critical' : ratio < 0.15 ? 'warn' : 'normal'
    return { readable: true, level, headroomMb: Math.floor(meminfo.MemAvailable / MB) }
  }
  if (platform === 'darwin') {
    const read = (name) => {
      const stdout = runProbe(deps, 'sysctl', ['-n', name])
      const value = stdout === null || stdout.trim() === '' ? Number.NaN : Number(stdout.trim())
      return Number.isSafeInteger(value) ? value : null
    }
    const levelCode = read('kern.memorystatus_vm_pressure_level')
    if (![1, 2, 4].includes(levelCode)) return { readable: false, reason: 'pressure_unreadable' }
    const memsize = read('hw.memsize')
    const vmStat = parseVmStat(runProbe(deps, 'vm_stat', []) ?? '')
    if (!memsize || memsize <= 0 || !vmStat) return { readable: false, reason: 'available_memory_unreadable' }
    const spareBytes = VM_STAT_SPARE.reduce((sum, name) => sum + vmStat.counters[name], 0) * vmStat.pageSize
    if (spareBytes > memsize) return { readable: false, reason: 'available_memory_implausible' }
    const level = levelCode === 4 ? 'critical' : levelCode === 2 ? 'warn' : 'normal'
    return { readable: true, level, headroomMb: Math.floor(spareBytes / MB) }
  }
  return { readable: false, reason: 'unsupported_platform' }
}

/** Fresh state for one run. */
export function createSupervisionState(startedAtMs) {
  return { startedAtMs, samples: 0, peakRssMb: 0, peakProcesses: 0, recentRssMb: [], lastLevel: null }
}

// One bounded diagnostic frame for an abort, without command arguments, paths or environment.
// The complete retained sample ring remains in the normal receipt. This frame survives even if
// the runner cannot upload that receipt; it does not change any supervision decision.
export function resourceStopDiagnostic(reason, state, limits, sample) {
  return {
    reason,
    limits: {
      sampleMs: limits.sampleMs, maxRssMb: limits.maxRssMb,
      maxProcesses: limits.maxProcesses, maxWallMs: limits.maxWallMs,
      hostReserveMb: limits.hostReserveMb, growthWindow: limits.growthWindow,
      growthMb: limits.growthMb, projectionSeconds: limits.projectionSeconds
    },
    peakRssMb: state.peakRssMb,
    peakProcesses: state.peakProcesses,
    sampleCount: state.samples,
    recentRssMb: state.recentRssMb.slice(-12),
    lastSample: sample ? {
      at: sample.at, rssMb: sample.rssMb, processes: sample.processes,
      level: sample.level, headroomMb: sample.headroomMb
    } : null
  }
}

/**
 * One supervision decision. Returns the next state and, when the run must stop, the reason.
 * Sustained growth means the RSS rose on every sample across the window and by more than growthMb
 * in total. It labels an imminent exhaustion stop, rather than treating a bounded startup ramp
 * far below the budget as exhaustion. A single spike or plateau is not a trend. Prediction needs
 * at least three consecutive rising samples. The policy rate is the latest interval rate plus
 * the fraction RSS/maxRssMb of any excess recency-weighted historical rate (interval weights
 * 1, 2, ...). Historical bursts carry more weight as available budget shrinks; the rate is never
 * below the latest interval. A single renewed increment can still be below the historical rate.
 * A run that would reach maxRssMb within projectionSeconds at this policy rate stops. Discounting
 * history can delay a stop during deceleration; this is not a physical forecast or proof against
 * an unseen spike. The hard limits and host checks above prediction remain unconditional.
 */
export function evaluateResourceSample(state, group, host, limits, nowMs) {
  const next = { ...state, samples: state.samples + 1, recentRssMb: [...state.recentRssMb] }
  if (!group.readable) return { state: next, stop: 'process_table_unreadable' }
  if (!host.readable) return { state: next, stop: 'host_memory_unreadable' }
  const rssMb = Math.round(group.rssKb / 1024)
  next.peakRssMb = Math.max(state.peakRssMb, rssMb)
  next.peakProcesses = Math.max(state.peakProcesses, group.count)
  next.lastLevel = host.level
  next.recentRssMb.push(rssMb)
  // Prediction needs three observations even when the supported sustained-label window is2.
  if (next.recentRssMb.length > Math.max(3, limits.growthWindow)) next.recentRssMb.shift()
  if (host.level === 'critical') return { state: next, stop: 'host_pressure_critical' }
  if (host.headroomMb < limits.hostReserveMb) return { state: next, stop: 'host_reserve_breached' }
  if (group.count > limits.maxProcesses) return { state: next, stop: 'process_limit' }
  if (rssMb > limits.maxRssMb) return { state: next, stop: 'rss_limit' }
  if (nowMs - state.startedAtMs > limits.maxWallMs) return { state: next, stop: 'wall_time_limit' }
  const window = next.recentRssMb
  const rising = window.every((value, index) => index === 0 || value > window[index - 1])
  const labelWindow = window.slice(-limits.growthWindow)
  const sustained = labelWindow.length === limits.growthWindow &&
    labelWindow.every((value, index) => index === 0 || value > labelWindow[index - 1]) &&
    labelWindow[labelWindow.length - 1] - labelWindow[0] > limits.growthMb
  if (window.length >= 3 && rising) {
    const intervals = window.length - 1
    const weightedGrowth = window.reduce((sum, value, index) =>
      index === 0 ? sum : sum + (value - window[index - 1]) * index, 0)
    const weightSum = intervals * (intervals + 1) / 2
    const weightedRate = weightedGrowth / weightSum / (limits.sampleMs / 1000)
    const latestRate = (window[window.length - 1] - window[window.length - 2]) / (limits.sampleMs / 1000)
    const occupancy = rssMb / limits.maxRssMb
    const ratePerSecond = latestRate + occupancy * Math.max(0, weightedRate - latestRate)
    if (ratePerSecond > 0 && (limits.maxRssMb - rssMb) / ratePerSecond < limits.projectionSeconds) {
      return { state: next, stop: sustained ? 'sustained_growth' : 'projected_rss_exhaustion' }
    }
  }
  return { state: next, stop: null }
}

/**
 * Exit status once supervision is settled. The child's own failure always wins; a passing child
 * passes only when closure, the lease release and the receipt were all verified.
 */
export function supervisedExitStatus(childStatus, evidence) {
  if (childStatus !== 0) return childStatus
  return evidence.closureVerified && evidence.leaseSettled && evidence.receiptWritten ? 0 : SUPERVISION_FAILURE_EXIT
}

/** Closure is verified only by a readable, empty group after a drain that knows its survivors. */
export function closureIsVerified(drainResult, after) {
  return after.readable && after.pids.length === 0 && Array.isArray(drainResult?.survivors) && drainResult.survivors.length === 0
}

const SHOWN_FLAG = /^--?[a-z][a-z0-9-]{0,40}(?:=[0-9]{1,9})?$/
const FLAG_WITH_VALUE = /^(--[a-z][a-z0-9-]{0,40})=/
const SHOWN_PATH = /^[\w./*-]{1,240}\.(?:ts|mts|cts|js|mjs|cjs)$/

/**
 * A command identity safe to store and show to other holders: the argument count, a hash of the
 * exact argv, and only flag names, numeric flag values and script paths. Everything else, such as
 * an inline script or a pattern, is redacted.
 */
export function describeCommand(args) {
  const shown = args.slice(0, 200).map((arg) => {
    if (SHOWN_FLAG.test(arg) || SHOWN_PATH.test(arg)) return arg
    const flag = FLAG_WITH_VALUE.exec(arg)
    return flag ? `${flag[1]}=<redacted>` : '<redacted>'
  })
  return { argCount: args.length, sha256: createHash('sha256').update(args.join('\0')).digest('hex'), args: shown }
}
