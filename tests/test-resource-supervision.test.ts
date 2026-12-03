import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_LIMITS,
  SUPERVISION_FAILURE_EXIT,
  closureIsVerified,
  createSupervisionState,
  describeCommand,
  evaluateResourceSample,
  readHostMemory,
  resourceStopDiagnostic,
  resolveSupervisionLimits,
  sampleProcessGroup,
  supervisedExitStatus
} from '../scripts/lib/test-resource-supervision.mjs'
import {
  acquireCampaignLease as acquireLease,
  classifyLease,
  isProcessAlive,
  pruneRoutineReceipts,
  recordLeaseGroup,
  refusalLines,
  releaseCampaignLease,
  resolveCampaignConfig,
  writeReceiptFile
} from '../scripts/lib/test-campaign-lease.mjs'

// The lease module is plain JavaScript; its result is a tagged union the tests read directly.
const acquireCampaignLease = (...args: Parameters<typeof acquireLease>) => acquireLease(...args) as any

// Every effect is injected: no process is spawned or signalled, no memory is allocated, and lease
// files live in a fresh temporary directory per case.

const host = (level = 'normal', headroomMb = 16_000) => ({ readable: true, level, headroomMb })
const group = (count: number, rssMb: number) => ({ readable: true, count, rssKb: rssMb * 1024, members: [] })
const BORN = 'Mon Oct 26 10:00:00 2026'

test('supervision limits come from explicit validated values, and an invalid value refuses', () => {
  assert.deepEqual(resolveSupervisionLimits({}), DEFAULT_LIMITS)
  const limits = resolveSupervisionLimits({ CODORQ_TEST_MAX_RSS_MB: '1024', CODORQ_TEST_MAX_PROCESSES: '40' })
  assert.equal(limits.maxRssMb, 1024)
  assert.equal(limits.maxProcesses, 40)
  for (const bad of ['0', '-5', '1.5', 'lots', '9007199254740993']) {
    assert.throws(() => resolveSupervisionLimits({ CODORQ_TEST_MAX_RSS_MB: bad }), /CODORQ_TEST_MAX_RSS_MB must be a positive integer/)
  }
  assert.throws(() => resolveSupervisionLimits({ CODORQ_TEST_GROWTH_WINDOW: '1' }), /at least 2/)
  assert.equal(DEFAULT_LIMITS.hostReserveMb, 12288)
  assert.equal(DEFAULT_LIMITS.maxOutputMb, 256)
  assert.throws(() => resolveSupervisionLimits({ CODORQ_TEST_HOST_RESERVE_MB: '0' }), /CODORQ_TEST_HOST_RESERVE_MB must be a positive integer/)
})

test('a process-group sample sums RSS of members only, and unreadable ps is never an empty group', () => {
  const ps = (stdout: string) => ({ spawnSync: () => ({ status: 0, stdout }) })
  const sample = sampleProcessGroup(10, ps(` 10 10 2048 ${BORN}\n 11 10 1024 ${BORN}\n 12 99 999999 ${BORN}\n`))
  assert.deepEqual(sample, { readable: true, count: 2, rssKb: 3072, members: [{ pid: 10, birth: BORN }, { pid: 11, birth: BORN }] })
  assert.equal(sampleProcessGroup(10, { spawnSync: () => ({ status: 1, stdout: '' }) }).readable, false)
  // A malformed or missing RSS is unknown, not zero, and a probe that timed out is not an empty table.
  assert.equal(sampleProcessGroup(10, ps(` 10 10 lots ${BORN}\n`)).readable, false)
  assert.equal(sampleProcessGroup(10, ps(` 10 10 2048 ${BORN}\n 11 10\n`)).readable, false)
  assert.equal(sampleProcessGroup(10, ps(` 10 10 -5 ${BORN}\n`)).readable, false)
  assert.equal(sampleProcessGroup(10, { spawnSync: () => ({ status: null, error: new Error('ETIMEDOUT'), stdout: ` 10 10 1 ${BORN}` }) }).readable, false)
  assert.equal(sampleProcessGroup(10, ps('')).readable, false)
})

test('host memory is read per platform, and an unsupported or unreadable source refuses', () => {
  const meminfo = (available: number) => `MemTotal:       1000000 kB\nMemAvailable:   ${available} kB\n`
  assert.deepEqual(readHostMemory({ platform: 'linux', readFile: () => meminfo(500000) }), { readable: true, level: 'normal', headroomMb: 488 })
  assert.equal(readHostMemory({ platform: 'linux', readFile: () => meminfo(100000) }).level, 'warn')
  assert.equal(readHostMemory({ platform: 'linux', readFile: () => meminfo(20000) }).level, 'critical')
  assert.equal(readHostMemory({ platform: 'linux', readFile: () => { throw new Error('denied') } }).readable, false)
  // macOS admission budget is free + speculative + inactive pages from vm_stat; pressure is only the
  // alarm, and a high memorystatus_level with large active memory is not spare memory.
  const GiB = 1024 * 1024 * 1024
  const pages = (bytes: number) => Math.floor(bytes / 16384)
  const vmStat = (counters: Record<string, number>, header = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)') =>
    [header, ...Object.entries(counters).map(([name, value]) => `${name}:${' '.repeat(20)}${value}.`), '"Translation faults":   99.'].join('\n')
  const quiet = { 'Pages free': pages(2 * GiB), 'Pages active': pages(10 * GiB), 'Pages inactive': pages(14 * GiB), 'Pages speculative': pages(1 * GiB), 'Pages wired down': pages(3 * GiB), 'Pages occupied by compressor': pages(1 * GiB) }
  const darwin = (sysctl: Record<string, string>, vm: string | null) => ({
    platform: 'darwin',
    spawnSync: (cmd: string, args: string[]) => {
      if (cmd === 'vm_stat') return vm === null ? { status: 1, stdout: '' } : { status: 0, stdout: vm }
      const value = sysctl[args[1]]
      return value === undefined ? { status: 1, stdout: '' } : { status: 0, stdout: `${value}\n` }
    }
  })
  const mac = (level: string, vm: string | null = vmStat(quiet), extra: Record<string, string> = {}) =>
    darwin({ 'kern.memorystatus_vm_pressure_level': level, 'kern.memorystatus_level': '81', 'hw.memsize': String(48 * GiB), ...extra }, vm)
  assert.deepEqual(readHostMemory(mac('1')), { readable: true, level: 'normal', headroomMb: 17 * 1024 }, 'free 2 + speculative 1 + inactive 14 GiB')
  assert.equal(readHostMemory(mac('2')).level, 'warn')
  assert.equal(readHostMemory(mac('4')).level, 'critical')
  assert.equal(readHostMemory(mac('7')).reason, 'pressure_unreadable')
  // The host snapshot from the review, exact counters and units: level 81 of 48 GiB would have claimed
  // ~38.9 GiB; free 46850 + speculative 33831 + inactive 1203002 pages of 16 KiB give 20057 MiB, which
  // is above a 16 GiB first admission. Inactive is a documented reclaimable estimate, not free memory.
  const snapshot = vmStat({ 'Pages free': 46850, 'Pages active': 1238630, 'Pages inactive': 1203002, 'Pages speculative': 33831, 'Pages wired down': 233963, 'Pages occupied by compressor': 328340 })
  assert.equal(readHostMemory(mac('1', snapshot)).headroomMb, 20057)
  // A synthetic busy host, not the snapshot: high memorystatus_level, mostly active, wired or compressed
  // memory and little spare. Only 1.25 GiB free+speculative and 10 GiB inactive count, below 16 GiB.
  const busy = vmStat({ 'Pages free': pages(1 * GiB), 'Pages speculative': pages(0.25 * GiB), 'Pages active': pages(19 * GiB), 'Pages inactive': pages(10 * GiB), 'Pages wired down': pages(3.5 * GiB), 'Pages occupied by compressor': pages(5 * GiB) })
  const busyHost = readHostMemory(mac('1', busy))
  assert.equal(busyHost.headroomMb, Math.floor(pages(11.25 * GiB) * 16384 / (1024 * 1024)))
  assert.ok(busyHost.headroomMb < 16384, 'admission would refuse despite a high memorystatus_level')
  const without = (name: string) => { const copy: Record<string, number> = { ...quiet }; delete copy[name]; return vmStat(copy) }
  assert.equal(readHostMemory(mac('1', without('Pages inactive'))).reason, 'available_memory_unreadable', 'a missing counter')
  assert.equal(readHostMemory(mac('1', `${vmStat(quiet)}\nPages free:   5.`)).reason, 'available_memory_unreadable', 'a duplicated counter')
  assert.equal(readHostMemory(mac('1', vmStat(quiet, 'Mach Virtual Memory Statistics: (page size of 12345 bytes)'))).reason, 'available_memory_unreadable', 'an unknown page size')
  assert.equal(readHostMemory(mac('1', vmStat({ ...quiet, 'Pages inactive': pages(60 * GiB) }))).reason, 'available_memory_implausible', 'more spare than physical memory')
  assert.equal(readHostMemory(mac('1', null)).reason, 'available_memory_unreadable', 'vm_stat failed')
  assert.equal(readHostMemory(mac('1', vmStat(quiet), { 'hw.memsize': 'garbage' })).reason, 'available_memory_unreadable')
  const hung = { platform: 'darwin', spawnSync: () => ({ status: null, error: new Error('ETIMEDOUT'), stdout: '1' }) }
  assert.equal(readHostMemory(hung).reason, 'pressure_unreadable', 'a probe that timed out is unreadable')
  assert.deepEqual(readHostMemory({ platform: 'win32' }), { readable: false, reason: 'unsupported_platform' })
})

test('each limit stops the run with its own reason', () => {
  const limits = resolveSupervisionLimits({ CODORQ_TEST_MAX_PROCESSES: '5', CODORQ_TEST_MAX_RSS_MB: '100', CODORQ_TEST_MAX_WALL_MS: '1000' })
  const start = createSupervisionState(0)
  assert.equal(evaluateResourceSample(start, group(2, 50), host(), limits, 10).stop, null)
  assert.equal(evaluateResourceSample(start, group(6, 50), host(), limits, 10).stop, 'process_limit')
  assert.equal(evaluateResourceSample(start, group(2, 101), host(), limits, 10).stop, 'rss_limit')
  assert.equal(evaluateResourceSample(start, group(2, 50), host(), limits, 1001).stop, 'wall_time_limit')
  assert.equal(evaluateResourceSample(start, group(2, 50), host('critical'), limits, 10).stop, 'host_pressure_critical')
  assert.equal(evaluateResourceSample(start, group(2, 50), host('warn'), limits, 10).stop, null)
  assert.equal(evaluateResourceSample(start, group(2, 50), host('normal', 12_287), limits, 10).stop, 'host_reserve_breached')
  assert.equal(evaluateResourceSample(start, { readable: false, count: 0, rssKb: 0, members: [] }, host(), limits, 10).stop, 'process_table_unreadable')
  assert.equal(evaluateResourceSample(start, group(2, 50), { readable: false }, limits, 10).stop, 'host_memory_unreadable')
})

test('resource-stop telemetry explains the unchanged growth decision without exposing command or environment', () => {
  const limits = { ...resolveSupervisionLimits(), growthWindow: 4, growthMb: 400, projectionSeconds: 2 }
  let state = createSupervisionState(0)
  let stop: string | null = null
  for (const [index, rss] of [3400, 3550, 3700, 3850].entries()) {
    const result = evaluateResourceSample(state, group(3, rss), host(), limits, index * 1000)
    state = result.state
    stop = result.stop
  }
  assert.equal(stop, 'sustained_growth')
  const before = JSON.stringify({ state, limits })
  const frame = resourceStopDiagnostic(stop, state, limits, {
    at: '2026-11-05T05:10:47.000Z', rssMb: 3850, processes: 3,
    level: 'normal', headroomMb: 16000, command: 'PRIVATE-COMMAND', env: 'PRIVATE-ENV'
  })
  assert.equal(frame.reason, 'sustained_growth')
  assert.deepEqual(frame.recentRssMb, [3400, 3550, 3700, 3850])
  assert.equal(frame.limits.growthMb, 400)
  assert.equal(frame.limits.maxRssMb, 4096)
  assert.equal(frame.lastSample?.headroomMb, 16000)
  assert.equal(frame.peakRssMb, 3850)
  assert.equal(frame.sampleCount, 4)
  assert.doesNotMatch(JSON.stringify(frame), /PRIVATE-/)
  assert.equal(JSON.stringify({ state, limits }), before, 'diagnostics never mutate the decision inputs')
  const long = resourceStopDiagnostic('output_limit', {
    ...state, recentRssMb: Array.from({ length: 40 }, (_, index) => index)
  }, limits, undefined)
  assert.deepEqual(long.recentRssMb, Array.from({ length: 12 }, (_, index) => index + 28))
  assert.equal(long.lastSample, null)
})

test('CI preserves both resource receipt sets after failures without widening the artifact path', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const steps = workflow.split(/\n      - name: /).filter((step) => /^Retain (test|pure-unit) resource receipts\n/.test(step))
  assert.equal(steps.length, 2)
  for (const step of steps) {
    assert.match(step, /if: \$\{\{ always\(\) \}\}/)
    assert.match(step, /uses: actions\/upload-artifact@[0-9a-f]{40} # v\d+(?:\.\d+)*\n/)
    assert.match(step, /path: ~\/\.codorq\/test-campaigns\/receipts\/run-\*\.json\n/)
    assert.match(step, /include-hidden-files: true/)
    assert.match(step, /retention-days: 7/)
  }
})

test('sustained growth stops near exhaustion, while a bounded ramp, spike or plateau does not', () => {
  const limits = resolveSupervisionLimits({ CODORQ_TEST_GROWTH_WINDOW: '4', CODORQ_TEST_GROWTH_MB: '300', CODORQ_TEST_PROJECTION_SECONDS: '2' })
  const run = (series: number[]) => {
    let state = createSupervisionState(0)
    let stop: string | null = null
    for (const [index, rss] of series.entries()) {
      const result = evaluateResourceSample(state, group(3, rss), host(), limits, index)
      state = result.state
      stop = stop ?? result.stop
    }
    return { stop, state }
  }
  assert.equal(run([100, 250, 400, 550]).stop, null, 'magnitude alone is not imminent exhaustion')
  assert.equal(run([3400, 3550, 3700, 3850]).stop, 'sustained_growth', 'same growth near the unchanged4096 cap stops')
  assert.equal(run([100, 900, 100, 120]).stop, null, 'a spike is not sustained growth')
  assert.equal(run([800, 800, 800, 800, 800]).stop, null, 'a plateau is not growth')
  assert.equal(run([100, 150, 200, 250]).stop, null, 'steady growth under the threshold continues')
  const { state } = run([100, 900, 100, 120])
  assert.equal(state.peakRssMb, 900)
  assert.equal(state.samples, 4)
})

test('the measured compiler trace remains below its budget while imminent exhaustion still stops', () => {
  // Exact RSS/headroom pairs from ac8e938a's17 retained samples. This is a deterministic
  // policy replay, not a new compiler run or proof of which process caused the RSS reset.
  const samples = [
    [516, 19299], [589, 18924], [680, 18960], [328, 19157], [815, 18789],
    [902, 18916], [955, 18857], [1027, 18539], [1120, 18499], [1201, 18481],
    [1289, 18473], [74, 19145], [534, 18905], [743, 18843], [827, 18810],
    [1061, 18652], [1121, 18685]
  ]
  const limits = resolveSupervisionLimits({
    CODORQ_TEST_MAX_PROCESSES: '64', CODORQ_TEST_MAX_RSS_MB: '2048',
    CODORQ_TEST_MAX_WALL_MS: '300000', CODORQ_TEST_HOST_RESERVE_MB: '4096',
    CODORQ_TEST_GROWTH_MB: '1024', CODORQ_TEST_PROJECTION_SECONDS: '2',
    CODORQ_TEST_MAX_OUTPUT_MB: '32'
  })
  let state = createSupervisionState(0)
  for (const [index, [rss, headroom]] of samples.entries()) {
    const result = evaluateResourceSample(state, group(3, rss), host('normal', headroom), limits, index * 1000)
    assert.equal(result.stop, null, `measured sample${index + 1}`)
    state = result.state
  }
  assert.equal(state.peakRssMb, 1289)
  assert.equal(state.samples, 17)
  assert.equal(samples.at(-1)![0] - samples.at(-6)![0], 1047, 'old magnitude rule aborted this below-cap ramp')
  const original = createSupervisionState(0)
  let rising = original
  for (const [index, rss] of [1700, 1800, 1900].entries()) {
    const result = evaluateResourceSample(rising, group(3, rss), host(), limits, index * 1000)
    rising = result.state
    assert.equal(result.stop, index === 2 ? 'projected_rss_exhaustion' : null,
      'imminent danger still stops even with only200MiB growth, below the1024MiB magnitude threshold')
  }
  assert.equal(evaluateResourceSample(original, group(3, 2049), host(), limits, 0).stop, 'rss_limit')
  assert.equal(evaluateResourceSample(original, group(3, 100), host('normal', 4095), limits, 0).stop, 'host_reserve_breached')
  assert.equal(evaluateResourceSample(original, group(3, 100), host('critical'), limits, 0).stop, 'host_pressure_critical')
})

test('the supported two-sample label window retains three-sample imminent-exhaustion protection', () => {
  const run = (series: number[], maxRssMb = '2048') => {
    const limits = resolveSupervisionLimits({
      CODORQ_TEST_GROWTH_WINDOW: '2', CODORQ_TEST_GROWTH_MB: '512',
      CODORQ_TEST_MAX_RSS_MB: maxRssMb, CODORQ_TEST_PROJECTION_SECONDS: '2'
    })
    assert.equal(limits.growthWindow, 2, 'the accepted configuration remains supported')
    let state = createSupervisionState(0)
    const stops: Array<string | null> = []
    for (const [index, rss] of series.entries()) {
      const result = evaluateResourceSample(state, group(3, rss), host(), limits, index * 1000)
      state = result.state
      stops.push(result.stop)
    }
    return { state, stops }
  }
  const danger = run([1000, 1600, 1900])
  assert.deepEqual(danger.stops, [null, null, 'projected_rss_exhaustion'])
  assert.deepEqual(danger.state.recentRssMb, [1000, 1600, 1900], 'prediction history is not capped at two')
  assert.deepEqual(run([500, 1100, 1700]).stops, [null, null, 'sustained_growth'],
    'the sustained label still uses two samples when their growth exceeds512')
  assert.deepEqual(run([100, 700, 1300], '10000').stops, [null, null, null],
    'the same two-sample magnitude below budget is not exhaustion')
  assert.deepEqual(run([100, 150, 200, 250, 300]).state.recentRssMb, [200, 250, 300],
    'prediction history remains bounded')
})

test('consistent growth that would reach the RSS limit within the projection window stops early', () => {
  const run = (series: number[], maxRssMb: string) => {
    const limits = resolveSupervisionLimits({ CODORQ_TEST_MAX_RSS_MB: maxRssMb })
    let state = createSupervisionState(0)
    let stop: string | null = null
    for (const [index, rss] of series.entries()) {
      const result = evaluateResourceSample(state, group(3, rss), host(), limits, index * 1000)
      state = result.state
      stop = stop ?? result.stop
    }
    return stop
  }
  assert.equal(run([100, 300, 500], '1000'), 'projected_rss_exhaustion', '200 MiB/s reaches 1000 MiB in 2.5 s')
  assert.equal(run([100, 300, 500], '10000'), null, 'the same rate is far from a larger limit')
  assert.equal(run([100, 600], '1000'), null, 'two samples are not a trend')
  assert.equal(run([100, 900, 100], '1000'), null, 'a spike is not a trend')
  assert.equal(resolveSupervisionLimits({ CODORQ_TEST_PROJECTION_SECONDS: '30' }).projectionSeconds, 30)
})

// The original 4cc3241b compiler receipt used this complete supervision envelope. These are
// deterministic policy cases, not compiler executions or evidence of future memory safety.
function projectionTrace(series: number[], overrides: Record<string, string> = {}) {
  const limits = resolveSupervisionLimits({
    CODORQ_TEST_SAMPLE_MS: '1000', CODORQ_TEST_MAX_PROCESSES: '128',
    CODORQ_TEST_MAX_RSS_MB: '3072', CODORQ_TEST_MAX_WALL_MS: '900000',
    CODORQ_TEST_GROWTH_WINDOW: '6', CODORQ_TEST_GROWTH_MB: '512',
    CODORQ_TEST_PROJECTION_SECONDS: '10', CODORQ_TEST_HOST_RESERVE_MB: '12288',
    CODORQ_TEST_MAX_OUTPUT_MB: '64', ...overrides
  })
  let state = createSupervisionState(0)
  const stops: Array<string | null> = []
  for (const [index, rss] of series.entries()) {
    const result = evaluateResourceSample(state, group(1, rss), host('normal', 16753), limits, index * limits.sampleMs)
    state = result.state
    stops.push(result.stop)
  }
  return { state, stops, limits }
}

test('recency-weighted projection does not extrapolate the first decelerating ramp as a sustained rate', () => {
  // Old mean: (397 + 135) / 2 = 266 MiB/s, 2312 / 266 = 8.69 s.
  // Weighted intervals: (397 + 2 * 135) / 3 = 222.33 MiB/s, 10.40 s.
  const trace = projectionTrace([228, 625, 760])
  assert.deepEqual(trace.stops, [null, null, null])
  assert.deepEqual(trace.state.recentRssMb, [228, 625, 760])
  assert.deepEqual(trace.limits, {
    sampleMs: 1000, maxProcesses: 128, maxRssMb: 3072, maxWallMs: 900000,
    growthWindow: 6, growthMb: 512, projectionSeconds: 10, hostReserveMb: 12288, maxOutputMb: 64
  })
  const continued = projectionTrace([228, 625, 760, 850, 900, 920, 930, 930])
  assert.deepEqual(continued.stops, Array(8).fill(null), 'continued slowdown and plateau, not a full-window blind period')
  assert.equal(continued.state.peakRssMb, 930)
  assert.equal(continued.state.samples, 8)
  assert.deepEqual(continued.state.recentRssMb, [760, 850, 900, 920, 930, 930])
})

test('projection still stops steady, accelerating and renewed dangerous growth before a full window', () => {
  assert.deepEqual(projectionTrace([228, 500, 772]).stops, [null, null, 'projected_rss_exhaustion'])
  assert.deepEqual(projectionTrace([100, 200, 700]).stops, [null, null, 'projected_rss_exhaustion'])
  assert.deepEqual(projectionTrace([228, 625, 760, 1200]).stops,
    [null, null, null, 'projected_rss_exhaustion'], 'renewed acceleration changes the decision on the very next sample')
  assert.deepEqual(projectionTrace([228, 625]).stops, [null, null], 'the existing three-observation rule remains')
})

test('decelerating near-cap growth and a transient slowdown retain early protection', () => {
  assert.deepEqual(projectionTrace([2000, 2600, 2900]).stops, [null, null, 'projected_rss_exhaustion'])
  assert.deepEqual(projectionTrace([2200, 2700, 2800]).stops, [null, null, 'projected_rss_exhaustion'])
  assert.deepEqual(projectionTrace([1800, 2400, 2410]).stops, [null, null, 'projected_rss_exhaustion'],
    'all intervals still contribute: the latest 10 MiB/s alone would miss this stop')
})

test('projection treats a spike, reset and plateau as broken trends without losing later danger', () => {
  assert.deepEqual(projectionTrace([228, 625, 760, 200, 220, 240, 260, 280, 300]).stops, Array(9).fill(null))
  assert.deepEqual(projectionTrace([228, 900, 228, 228, 228]).stops, Array(5).fill(null))
  assert.deepEqual(projectionTrace([200, 200, 200, 200, 400, 700, 1100, 1600, 2200]).stops,
    [null, null, null, null, null, null, null, null, 'sustained_growth'], 'a plateau rolls out of the bounded ring')
})

test('recency weighting preserves the supported minimum window and configured sample units', () => {
  const small = projectionTrace([228, 625, 760], { CODORQ_TEST_GROWTH_WINDOW: '2' })
  assert.deepEqual(small.stops, [null, null, null])
  assert.equal(small.limits.growthWindow, 2)
  assert.deepEqual(small.state.recentRssMb, [228, 625, 760])
  assert.deepEqual(projectionTrace([2000, 2600, 2900], { CODORQ_TEST_GROWTH_WINDOW: '2' }).stops,
    [null, null, 'projected_rss_exhaustion'])
  assert.deepEqual(projectionTrace([228, 625, 760], { CODORQ_TEST_SAMPLE_MS: '500' }).stops,
    [null, null, 'projected_rss_exhaustion'], 'the same increments in half the time are still dangerous')
  assert.deepEqual(projectionTrace([228, 625, 760], { CODORQ_TEST_SAMPLE_MS: '2000' }).stops, [null, null, null])
})

test('hard and unreadable stops remain unconditional after a deferred projection', () => {
  const { state, limits } = projectionTrace([228, 625, 760])
  assert.equal(evaluateResourceSample(state, group(1, 3073), host(), limits, 3000).stop, 'rss_limit')
  assert.equal(evaluateResourceSample(state, group(129, 760), host(), limits, 3000).stop, 'process_limit')
  assert.equal(evaluateResourceSample(state, group(1, 760), host(), limits, 900001).stop, 'wall_time_limit')
  assert.equal(evaluateResourceSample(state, group(1, 760), host('critical'), limits, 3000).stop, 'host_pressure_critical')
  assert.equal(evaluateResourceSample(state, group(1, 760), host('normal', 12287), limits, 3000).stop, 'host_reserve_breached')
  assert.equal(evaluateResourceSample(state, { readable: false }, host(), limits, 3000).stop, 'process_table_unreadable')
  assert.equal(evaluateResourceSample(state, group(1, 760), { readable: false }, limits, 3000).stop, 'host_memory_unreadable')
})

test('budget-aware projection covers nearby ramps, occupancy and sampling variations without a slowdown exemption', () => {
  // Each row specifies policy outcomes at 500/1000/2000 ms. No expected-rate implementation
  // is duplicated here. Faster observations or less remaining budget can make slowdown dangerous.
  const cases: Array<{ name: string; rss: number[]; stops: boolean[]; shortWindowStops?: boolean[] }> = [
    { name: 'original receipt', rss: [228, 625, 760], stops: [true, false, false] },
    { name: 'qualification receipt', rss: [223, 631, 778], stops: [true, false, false] },
    { name: 'nearby lower start', rss: [100, 500, 650], stops: [true, false, false] },
    { name: 'nearby higher start', rss: [300, 680, 800], stops: [true, false, false] },
    { name: 'mild slowdown still dangerous', rss: [200, 500, 750], stops: [true, true, false] },
    { name: 'rapid slowdown still dangerous', rss: [100, 1000, 1800], stops: [true, true, true] },
    { name: 'steady danger', rss: [228, 500, 772], stops: [true, true, false] },
    { name: 'accelerating danger', rss: [100, 200, 700], stops: [true, true, true] },
    { name: 'slow steady growth', rss: [100, 150, 200], stops: [false, false, false] },
    { name: 'near-cap slowdown', rss: [2000, 2600, 2900], stops: [true, true, true] },
    { name: 'transient near-cap slowdown', rss: [1800, 2400, 2410], stops: [true, true, true] },
    { name: 'intermediate occupancy', rss: [1000, 1300, 1400], stops: [true, false, false] },
    // Here the last increment rises from 10 to 105, but remains below the historical rate.
    // Latest-only would miss the 1000 ms stop; do not treat every renewed increment as L >= W.
    { name: 'mixed-history renewal', rss: [700, 1500, 1510, 1615], stops: [true, true, false], shortWindowStops: [true, false, false] }
  ]
  for (const { name, rss, stops, shortWindowStops } of cases) {
    for (const scale of [1, 2, 4]) {
      for (const window of [2, 6]) {
        for (const [index, sampleMs] of [500, 1000, 2000].entries()) {
          const trace = projectionTrace(rss.map((value) => value * scale), {
            CODORQ_TEST_MAX_RSS_MB: String(3072 * scale),
            CODORQ_TEST_SAMPLE_MS: String(sampleMs), CODORQ_TEST_GROWTH_WINDOW: String(window)
          })
          const expected = window === 2 ? shortWindowStops ?? stops : stops
          assert.equal(trace.stops.some((stop) => stop !== null), expected[index], `${name}, scale ${scale}, window ${window}, sample ${sampleMs}`)
          assert.ok(trace.state.recentRssMb.length <= Math.max(3, window))
        }
      }
    }
  }
})

test('normalized slowdown families retain their policy across small and large RSS budgets', () => {
  // Fixed sixteenths/sixty-fourths keep all inputs integral at every cap, so scaling does not
  // introduce RSS-rounding differences. These families vary the shape as well as the cap.
  const families = [
    { units: [4, 12, 15], stops: [true, false, false] },
    { units: [4, 8, 12], stops: [true, false, false] },
    { units: [4, 8, 20], stops: [true, true, true] },
    { units: [40, 54, 60], stops: [true, true, true] }
  ]
  for (const { units, stops } of families) {
    for (const cap of [1024, 2048, 3072, 4096]) {
      for (const window of [2, 6]) {
        for (const [index, sampleMs] of [500, 1000, 2000].entries()) {
          const trace = projectionTrace(units.map((value) => value * cap / 64), {
            CODORQ_TEST_MAX_RSS_MB: String(cap), CODORQ_TEST_GROWTH_WINDOW: String(window), CODORQ_TEST_SAMPLE_MS: String(sampleMs)
          })
          assert.equal(trace.stops.some((stop) => stop !== null), stops[index], `shape ${units}, cap ${cap}, window ${window}, sample ${sampleMs}`)
        }
      }
    }
  }
})

test('the same growth shifted toward the cap never receives less protection', () => {
  for (const window of [2, 6]) {
    const outcomes = [0, 700, 1400, 2000].map((shift) =>
      projectionTrace([100, 500, 650].map((rss) => rss + shift), {
        CODORQ_TEST_GROWTH_WINDOW: String(window)
      }).stops.some((stop) => stop !== null))
    assert.deepEqual(outcomes, [false, true, true, true], 'unchanged increments, shrinking available budget')
  }
})

test('constant-rate projection preserves the strict horizon boundary and neighboring budgets', () => {
  // 200 MiB/s, final RSS 700: at cap 2700, the remaining 2000 MiB lasts exactly ten seconds.
  for (const scale of [1, 2, 4]) {
    for (const window of [2, 6]) {
      for (const sampleMs of [500, 1000, 2000]) {
        for (const [cap, stopped] of [[2699, true], [2700, false], [2701, false]] as const) {
          const trace = projectionTrace([300, 500, 700].map((rss) => rss * scale), {
            CODORQ_TEST_MAX_RSS_MB: String(cap * scale), CODORQ_TEST_SAMPLE_MS: String(sampleMs),
            CODORQ_TEST_PROJECTION_SECONDS: String(10 * sampleMs / 1000), CODORQ_TEST_GROWTH_WINDOW: String(window)
          })
          assert.equal(trace.stops.some((stop) => stop !== null), stopped, `cap ${cap}, scale ${scale}, sample ${sampleMs}, window ${window}`)
        }
      }
    }
  }
})

test('slowdown and broken histories do not conceal later renewed danger', () => {
  assert.deepEqual(projectionTrace([700, 1500, 1510, 1615]).stops, [null, null, null, 'projected_rss_exhaustion'],
    'a renewed increment still below history retains excess history rather than using latest alone')
  assert.deepEqual(projectionTrace([700, 1500, 1510, 1615], { CODORQ_TEST_GROWTH_WINDOW: '2' }).stops, Array(4).fill(null),
    'the supported shorter ring has already discarded the old burst at the fourth sample')
  for (const window of [2, 6]) {
    const env = { CODORQ_TEST_GROWTH_WINDOW: String(window) }
    assert.deepEqual(projectionTrace([223, 631, 778, 850, 900, 920, 930, 930], env).stops, Array(8).fill(null))
    assert.deepEqual(projectionTrace([223, 631, 778, 1200], env).stops,
      [null, null, null, 'projected_rss_exhaustion'])
    assert.deepEqual(projectionTrace([223, 631, 778, 200, 220, 240, 260, 280, 300], env).stops, Array(9).fill(null))
    assert.deepEqual(projectionTrace([223, 900, 223, 223, 223], env).stops, Array(5).fill(null))
  }
})

test('settled exit status keeps a failure and never turns unknown cleanup into a pass', () => {
  const verified = { closureVerified: true, leaseSettled: true, receiptWritten: true }
  assert.equal(supervisedExitStatus(0, verified), 0)
  assert.equal(supervisedExitStatus(0, { ...verified, closureVerified: false }), SUPERVISION_FAILURE_EXIT)
  assert.equal(supervisedExitStatus(0, { ...verified, leaseSettled: false }), SUPERVISION_FAILURE_EXIT)
  assert.equal(supervisedExitStatus(0, { ...verified, receiptWritten: false }), SUPERVISION_FAILURE_EXIT)
  assert.equal(supervisedExitStatus(1, { ...verified, closureVerified: false }), 1, 'the child failure is what the caller sees')
  const empty = { readable: true, pids: [] }
  assert.equal(closureIsVerified({ survivors: [] }, empty), true)
  assert.equal(closureIsVerified({ survivors: null }, empty), false, 'unknown survivors')
  assert.equal(closureIsVerified({ survivors: [7] }, empty), false)
  assert.equal(closureIsVerified({ survivors: [] }, { readable: false, pids: [] }), false, 'unreadable final listing')
  assert.equal(closureIsVerified({ survivors: [] }, { readable: true, pids: [7] }), false)
})

test('a stored command keeps flag names, numbers and script paths and redacts everything else', () => {
  const canary = 'sk-canary-0123456789'
  const described = describeCommand(['--import', 'tsx', '--test', '--test-timeout=60000', '-e', `fetch("${canary}")`, `--test-name-pattern=${canary}`, 'tests/a.test.ts', canary])
  assert.deepEqual(described.args, ['--import', '<redacted>', '--test', '--test-timeout=60000', '-e', '<redacted>', '--test-name-pattern=<redacted>', 'tests/a.test.ts', '<redacted>'])
  assert.equal(described.argCount, 9)
  assert.match(described.sha256, /^[0-9a-f]{64}$/)
  assert.equal(JSON.stringify(described).includes(canary), false)
})

const runIdFor = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
// Campaign directories must be canonical, and the system temporary directory may sit behind a
// symlink (macOS /var), so every fixture directory is resolved first.
const privateTmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))
const writePrivate = (path: string, data: string) => writeFileSync(path, data, { mode: 0o600 })

function leaseHarness(overrides: Record<string, unknown> = {}, env: Record<string, string> = {}, reserveMb = 4096) {
  const dir = privateTmp('codorq-lease-test-')
  const alive = new Map<number, string>()
  const groups = new Map<number, number[]>()
  const deps = {
    fs,
    uid: process.getuid!(),
    isAlive: (pid: number) => alive.has(pid),
    processBirth: (pid: number) => alive.get(pid) ?? null,
    groupMembers: (pgid: number) => ({ readable: true, pids: groups.get(pgid) ?? [] }),
    headroomMb: () => 20_000,
    ...overrides
  } as any
  const config = resolveCampaignConfig({ CODORQ_TEST_CAMPAIGN_DIR: dir, ...env }, { homeDir: '/unused', reserveMb, hostReserveMb: 12288 })
  const identity = (pid: number) => ({ runId: runIdFor(pid), pid, birth: `birth-${pid}`, cwd: '/w', taskId: 't', acquiredAt: 'now' })
  const take = (pid: number, cfg = config) => {
    alive.set(pid, `birth-${pid}`)
    return acquireCampaignLease(cfg, identity(pid), deps)
  }
  return { dir, alive, groups, deps, config, identity, take }
}

const writeLease = (dir: string, slot: number, lease: Record<string, unknown>) =>
  writePrivate(join(dir, `slot-${slot}.json`), JSON.stringify({ format: 2, reservedMb: 4096, state: 'active', ...lease }))

test('the default single slot admits one campaign and refuses a second without waiting', () => {
  const h = leaseHarness()
  const first = h.take(100)
  assert.equal(first.ok, true)
  assert.equal(first.lease.state, 'launching')
  assert.equal(existsSync(join(h.dir, 'admission.lock')), false, 'the admission lock is released')
  const second = h.take(200)
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'campaign_active')
  assert.equal(second.holders[0].runId, runIdFor(100))
  assert.equal(second.holders[0].reason, 'owner_running')
})

test('admission is one serialized step, and a held or stale admission lock is never taken over', () => {
  const h = leaseHarness()
  const lock = join(h.dir, 'admission.lock')
  writePrivate(lock, JSON.stringify({ format: 1, runId: runIdFor(300), pid: 300, birth: 'birth-300' }))
  h.alive.set(300, 'birth-300')
  assert.equal(h.take(100).reason, 'admission_in_progress', 'another admission is running')
  h.alive.delete(300)
  assert.equal(h.take(100).reason, 'admission_lock_stale', 'a crashed admission is reported, not reclaimed')
  writePrivate(lock, 'garbage')
  assert.equal(h.take(100).reason, 'admission_lock_unreadable')
  assert.equal(readFileSync(lock, 'utf-8'), 'garbage', 'the lock file is left for an operator')
  assert.equal(existsSync(join(h.dir, 'slot-0.json')), false, 'nothing was admitted')
})

test('every lease in the directory counts, whatever slot policy wrote it', () => {
  const h = leaseHarness()
  h.alive.set(500, 'birth-500')
  writeLease(h.dir, 5, { runId: runIdFor(500), pid: 500, birth: 'birth-500', pgid: 5000 })
  const single = h.take(100)
  assert.equal(single.reason, 'campaign_active', 'a live higher slot blocks a single-slot caller')
  const two = resolveCampaignConfig({ CODORQ_TEST_CAMPAIGN_DIR: h.dir, CODORQ_TEST_CAMPAIGN_SLOTS: '2' }, { homeDir: '/unused', reserveMb: 4096, hostReserveMb: 12288 })
  const short = h.take(100, two)
  assert.equal(short.reason, 'insufficient_headroom')
  assert.equal(short.requiredMb, 12288 + 4096 + 4096, 'the higher slot reserve is included')
})

test('a lease is reclaimed only when its owner is gone and its process group is empty', () => {
  const h = leaseHarness()
  const first = h.take(100)
  recordLeaseGroup(first, 4100, h.deps)
  assert.equal(JSON.parse(readFileSync(first.path, 'utf-8')).state, 'active')
  h.alive.delete(100)
  h.groups.set(4100, [4100, 4101])
  const blocked = h.take(200)
  assert.equal(blocked.ok, false, 'survivors of a crashed owner keep the host serialized')
  assert.equal(blocked.holders[0].reason, 'group_members_remain')
  h.groups.delete(4100)
  const taken = h.take(200)
  assert.equal(taken.ok, true)
  assert.equal(taken.reclaimed[0].runId, runIdFor(100))
  assert.equal(taken.reclaimed[0].reason, 'owner_exited')
  assert.equal(JSON.parse(readFileSync(taken.path, 'utf-8')).runId, runIdFor(200))
})

test('a lease that never recorded its group is held after its owner is gone', () => {
  // The owner died between launching the child and recording its group: a child may be running
  // that nothing can identify, so the slot stays held for an operator.
  const h = leaseHarness()
  h.take(100)
  h.alive.delete(100)
  const result = h.take(200)
  assert.equal(result.reason, 'campaign_active')
  assert.equal(result.holders[0].reason, 'launch_uncertain')
  assert.equal(JSON.parse(readFileSync(join(h.dir, 'slot-0.json'), 'utf-8')).runId, runIdFor(100))
})

test('a reused owner pid is detected by its start time, and unreadable evidence is held', () => {
  const h = leaseHarness()
  const first = h.take(100)
  recordLeaseGroup(first, 4100, h.deps)
  h.alive.set(100, 'a different process')
  assert.equal(classifyLease(JSON.parse(readFileSync(first.path, 'utf-8')), h.deps).reason, 'owner_pid_reused')
  const unreadableBirth = { ...h.deps, processBirth: () => null }
  assert.equal(classifyLease({ runId: 'x', pid: 100, birth: 'birth-100', state: 'active', pgid: 7 }, unreadableBirth).reason, 'owner_birth_unreadable')
  const unreadableGroup = { ...h.deps, isAlive: () => false, groupMembers: () => ({ readable: false, pids: [] }) }
  assert.equal(classifyLease({ runId: 'x', pid: 100, birth: 'b', state: 'active', pgid: 7 }, unreadableGroup).reason, 'group_unreadable')
})

test('only ESRCH proves an owner is gone', () => {
  const failing = (code: string) => ({ kill: () => { throw Object.assign(new Error(code), { code }) } })
  assert.equal(isProcessAlive(100, failing('ESRCH')), false)
  assert.equal(isProcessAlive(100, failing('EPERM')), true)
  assert.equal(isProcessAlive(100, failing('EINVAL')), true)
  assert.equal(isProcessAlive(100, { kill: () => true }), true)
})

test('an unparseable, incomplete or symlinked lease is held and never removed', () => {
  const h = leaseHarness()
  const path = join(h.dir, 'slot-0.json')
  writePrivate(path, 'not json')
  const result = h.take(200)
  assert.equal(result.ok, false)
  assert.equal(result.holders[0].reason, 'lease_unreadable')
  assert.equal(readFileSync(path, 'utf-8'), 'not json')

  const missingBirth = leaseHarness()
  writeLease(missingBirth.dir, 0, { runId: runIdFor(100), pid: 100, pgid: 4100 })
  assert.equal(missingBirth.take(200).holders[0].reason, 'lease_unreadable')
  assert.equal(existsSync(join(missingBirth.dir, 'slot-0.json')), true)

  const linked = leaseHarness()
  const target = join(privateTmp('codorq-lease-target-'), 'lease.json')
  writePrivate(target, JSON.stringify({ format: 2, runId: runIdFor(100), pid: 100, birth: 'birth-100', reservedMb: 4096, state: 'active', pgid: 4100 }))
  symlinkSync(target, join(linked.dir, 'slot-0.json'))
  assert.equal(linked.take(200).holders[0].reason, 'lease_unreadable')
  assert.equal(existsSync(target), true)
})

test('a lease is read only as a small private regular file of this user, without blocking', () => {
  const valid = { runId: runIdFor(100), pid: 100, birth: 'birth-100', pgid: 4100 }
  const reasonFor = (prepare: (path: string, h: ReturnType<typeof leaseHarness>) => void, overrides: Record<string, unknown> = {}) => {
    const h = leaseHarness(overrides)
    h.alive.set(100, 'birth-100')
    prepare(join(h.dir, 'slot-0.json'), h)
    return h.take(200).holders[0].reason
  }
  const writeValid = (path: string) => writePrivate(path, JSON.stringify({ format: 2, reservedMb: 4096, state: 'active', ...valid }))
  assert.equal(reasonFor(writeValid), 'owner_running', 'the control lease is readable')
  assert.equal(reasonFor((path) => { writeValid(path); chmodSync(path, 0o644) }), 'lease_unreadable', 'readable by others')
  assert.equal(reasonFor((path) => { writeValid(path); linkSync(path, `${path}.alias`) }), 'lease_unreadable', 'a hard link')
  assert.equal(reasonFor((path) => writePrivate(path, JSON.stringify({ format: 2, reservedMb: 4096, state: 'active', ...valid, pad: 'x'.repeat(300 * 1024) }))), 'lease_unreadable', 'oversize')
  // A FIFO or device is refused from fstat before any read; the open itself is non-blocking.
  let opened = 0
  const notRegular = { ...fs, openSync: (...args: any[]) => { opened = args[1]; return (fs.openSync as any)(...args) }, fstatSync: (fd: number) => ({ ...fs.fstatSync(fd), isFile: () => false }) }
  assert.equal(reasonFor(writeValid, { fs: notRegular }), 'lease_unreadable', 'not a regular file')
  assert.equal(opened & fs.constants.O_NONBLOCK, fs.constants.O_NONBLOCK)
})

test('the campaign directory must be private to this user and reached without symlinks', () => {
  const h = leaseHarness()
  chmodSync(h.dir, 0o755)
  const result = h.take(100)
  assert.equal(result.reason, 'campaign_dir_unsafe')
  assert.equal(result.detail, 'not_private')
  const config = (dir: string) => resolveCampaignConfig({ CODORQ_TEST_CAMPAIGN_DIR: dir }, { homeDir: '/unused', reserveMb: 4096, hostReserveMb: 12288 })
  const linkedDir = join(privateTmp('codorq-lease-link-'), 'campaigns')
  symlinkSync(h.dir, linkedDir)
  assert.equal(h.take(100, config(linkedDir)).detail, 'not_a_directory')
  const realParent = privateTmp('codorq-lease-parent-')
  const linkedParent = join(privateTmp('codorq-lease-alias-'), 'parent')
  symlinkSync(realParent, linkedParent)
  assert.equal(h.take(100, config(join(linkedParent, 'campaigns'))).detail, 'symlinked_path', 'a symlinked ancestor')
})

test('every refusal, including an unexpected filesystem error, has one reportable shape', () => {
  const failing = (name: string, when: (...args: any[]) => boolean = () => true) => ({
    ...fs,
    [name]: (...args: any[]) => {
      if (when(...args)) throw Object.assign(new Error(name), { code: 'EACCES' })
      return (fs as any)[name](...args)
    }
  })
  const refusals = [
    leaseHarness({ fs: failing('readdirSync') }).take(100),
    leaseHarness({ fs: failing('openSync', (_path: string, flags: unknown) => flags === 'wx') }).take(100),
    leaseHarness({ fs: failing('mkdirSync') }).take(100)
  ]
  assert.deepEqual(refusals.map((result) => [result.reason, result.detail]), [
    ['admission_failed', 'EACCES'],
    ['admission_failed', 'EACCES'],
    ['campaign_dir_unsafe', 'unusable:EACCES']
  ])
  const unreadableInventory = leaseHarness({ fs: failing('readdirSync') })
  unreadableInventory.take(100)
  assert.equal(existsSync(join(unreadableInventory.dir, 'admission.lock')), false, 'the lock is released after a failed admission')

  const lockHeld = leaseHarness()
  writePrivate(join(lockHeld.dir, 'admission.lock'), JSON.stringify({ format: 1, runId: runIdFor(300), pid: 300, birth: 'birth-300' }))
  lockHeld.alive.set(300, 'birth-300')
  const busy = leaseHarness({ headroomMb: () => 1000 })
  for (const result of [...refusals, lockHeld.take(100), busy.take(100)]) {
    assert.equal(result.ok, false)
    assert.ok(Array.isArray(result.holders) && Array.isArray(result.reclaimed), result.reason)
    assert.ok(Array.isArray(refusalLines(result)), result.reason)
  }
  assert.match(refusalLines(lockHeld.take(100)).join('\n'), /admission lock .* held by run/)
  assert.match(refusalLines(busy.take(100)).join('\n'), /below the required 16384 MiB/)
})

test('release removes only the lease this run owns', () => {
  const h = leaseHarness()
  const first = h.take(100)
  const impostor = { ...first, lease: { ...first.lease, runId: runIdFor(999) } }
  assert.deepEqual(releaseCampaignLease(impostor, h.deps), { released: false, reason: 'not_own_lease' })
  assert.equal(existsSync(first.path), true)
  assert.deepEqual(releaseCampaignLease(first, h.deps), { released: true })
  assert.equal(existsSync(first.path), false)
})

test('the first campaign needs the preserved host reserve plus its own reserve', () => {
  const run = (headroomMb: number) => leaseHarness({ headroomMb: () => headroomMb }).take(100)
  assert.equal(leaseHarness().config.hostReserveMb, 12288)
  assert.equal(run(16384).ok, true, '12 GiB host reserve plus a 4 GiB campaign')
  const short = run(16383)
  assert.equal(short.reason, 'insufficient_headroom')
  assert.equal(short.requiredMb, 16384)
  assert.equal(run(Number.NaN).reason, 'headroom_unreadable')
  assert.throws(() => resolveCampaignConfig({ CODORQ_TEST_CAMPAIGN_RESERVE_MB: '1024' }, { homeDir: '/h', reserveMb: 4096, hostReserveMb: 1 }), /at least the RSS limit/)
})

test('opt-in concurrency admits a second campaign only within measured headroom', () => {
  const run = (headroomMb: number) => {
    let headroom = 100_000
    const h = leaseHarness({ headroomMb: () => headroom }, { CODORQ_TEST_CAMPAIGN_SLOTS: '2', CODORQ_TEST_CAMPAIGN_RESERVE_MB: '3000' }, 3000)
    assert.equal(h.take(100).ok, true)
    headroom = headroomMb
    return h.take(200)
  }
  assert.equal(run(18288).ok, true, 'host reserve plus the live reserve plus this reserve')
  assert.equal(run(18287).reason, 'insufficient_headroom')
  assert.equal(run(Number.NaN).reason, 'headroom_unreadable')
  assert.throws(() => resolveCampaignConfig({ CODORQ_TEST_CAMPAIGN_SLOTS: '0' }, { homeDir: '/h', reserveMb: 1, hostReserveMb: 1 }), /SLOTS/)
})

test('receipts are written once and only routine receipts of the same checkout and task are pruned', () => {
  const dir = join(privateTmp('codorq-receipts-'), 'receipts')
  const deps = { fs, uid: process.getuid!() }
  const receipts: Array<[number, boolean, string]> = [[1, true, 'mine'], [2, true, 'mine'], [3, true, 'mine'], [4, false, 'mine'], [6, true, 'other']]
  for (const [n, routine, retentionKey] of receipts) {
    writeReceiptFile(dir, runIdFor(n), { routine, retentionKey }, deps)
    utimesSync(join(dir, `run-${runIdFor(n)}.json`), n, n)
  }
  assert.throws(() => writeReceiptFile(dir, runIdFor(1), { routine: true }, deps), /already exists/)
  const outside = join(privateTmp('codorq-receipt-outside-'), 'kept.json')
  writePrivate(outside, JSON.stringify({ routine: true, retentionKey: 'mine' }))
  symlinkSync(outside, join(dir, `run-${runIdFor(5)}.json`))
  writePrivate(join(dir, 'notes.json'), JSON.stringify({ routine: true, retentionKey: 'mine' }))
  assert.equal(pruneRoutineReceipts(dir, 1, 'mine', deps), 2)
  assert.equal(existsSync(join(dir, `run-${runIdFor(3)}.json`)), true, 'the newest routine receipt is kept')
  assert.equal(existsSync(join(dir, `run-${runIdFor(1)}.json`)), false)
  assert.equal(existsSync(join(dir, `run-${runIdFor(4)}.json`)), true, 'failure evidence is kept')
  assert.equal(existsSync(join(dir, `run-${runIdFor(6)}.json`)), true, 'another checkout or task keeps its receipts')
  assert.equal(existsSync(outside), true, 'a symlinked receipt is never followed')
  assert.equal(existsSync(join(dir, 'notes.json')), true)
})
