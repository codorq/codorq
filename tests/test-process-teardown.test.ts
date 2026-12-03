import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  classifyTeardownTarget,
  createIdempotentDrain,
  drainProcessGroup,
  listProcessGroupMembers
} from '../scripts/lib/process-tree-teardown.mjs'

const RUNNER = new URL('../scripts/run-tests.mjs', import.meta.url).pathname

// ps rows as pid, pgid, RSS in KiB and start time; the start time is part of a process identity.
const BORN = 'Mon Oct 26 10:00:00 2026'
const psRows = (rows: Array<[number, number]>, born = BORN) => rows.map(([pid, pgid]) => `${pid} ${pgid} 1024 ${born}`).join('\n')

function psTable(rows: Array<[number, number]>, status = 0) {
  return () => ({ status, stdout: psRows(rows) })
}

function teardownDeps(rows: Array<[number, number]>, overrides: Record<string, unknown> = {}) {
  const signals: Array<[number, string]> = []
  let table = rows
  return {
    signals,
    setTable: (next: Array<[number, number]>) => { table = next },
    deps: {
      spawnSync: () => psTable(table)(),
      signalGroup: (pgid: number, signal: string) => { signals.push([pgid, signal]) },
      now: () => Date.now(),
      sleep: async () => {},
      ownPgid: 999_001,
      graceMs: 30,
      pollMs: 5,
      ...overrides
    } as any
  }
}

test('teardown refuses every target it cannot prove it owns', () => {
  const { deps } = teardownDeps([[500, 500], [501, 500]])
  for (const pgid of [0, 1, -5, Number.NaN]) {
    assert.equal(classifyTeardownTarget(pgid as number, deps).reason, 'invalid_pgid', `pgid ${pgid}`)
  }
  // Signalling our own group would take down the runner instead of the tree it owns.
  assert.equal(classifyTeardownTarget(999_001, deps).reason, 'own_process_group')
  // An unreadable process table is not evidence of an empty group.
  const unreadable = teardownDeps([], { spawnSync: () => ({ status: 1, stdout: '' }) })
  assert.equal(classifyTeardownTarget(500, unreadable.deps).reason, 'process_table_unreadable')
  const empty = teardownDeps([[900, 900]])
  assert.equal(classifyTeardownTarget(500, empty.deps).reason, 'already_exited')
  // The leader is reaped first and its pid can be recycled as another group's id; a group holding
  // nothing we recorded while the leader was alive is not ours to kill.
  const recycled = teardownDeps([[500, 500], [777, 500]], { recordedMembers: new Map([[12_345, BORN]]) })
  assert.equal(classifyTeardownTarget(500, recycled.deps).reason, 'pid_reuse_ambiguous')
  // The same pid with another start time is another process: a bare pid is not ownership.
  const reborn = teardownDeps([[500, 500]], { recordedMembers: new Map([[500, 'Sun Oct 25 09:00:00 2026']]) })
  assert.equal(classifyTeardownTarget(500, reborn.deps).reason, 'pid_reuse_ambiguous')
  const owned = teardownDeps([[500, 500], [777, 500]], { recordedMembers: new Map([[500, BORN]]) })
  assert.deepEqual(classifyTeardownTarget(500, owned.deps).pids, [500, 777])
})

test('a refused target is never signalled', async () => {
  const { deps, signals } = teardownDeps([[900, 900]])
  const result = await drainProcessGroup(500, deps)
  assert.equal(result.signalled, false)
  assert.equal(result.reason, 'already_exited')
  assert.deepEqual(result.survivors, [])
  assert.deepEqual(signals, [])
  // A group recycled before the drain began is refused with unknown closure, never signalled.
  const recycled = teardownDeps([[500, 500], [888, 500]], { recordedMembers: new Map([[501, BORN]]) })
  const refused = await drainProcessGroup(500, recycled.deps)
  assert.equal(refused.reason, 'pid_reuse_ambiguous')
  assert.equal(refused.survivors, null)
  assert.deepEqual(recycled.signals, [])
})

test('teardown sends SIGTERM first and escalates to SIGKILL only after the grace period', async () => {
  const { deps, signals } = teardownDeps([[500, 500], [501, 500]])
  const result = await drainProcessGroup(500, deps)
  assert.deepEqual(signals, [[500, 'SIGTERM'], [500, 'SIGKILL']], 'TERM precedes KILL')
  assert.equal(result.escalated, true)
  assert.equal(result.reason, 'killed')
})

test('a group that exits inside the grace period is never killed', async () => {
  const harness = teardownDeps([[500, 500], [501, 500]])
  let looks = 0
  const deps = {
    ...harness.deps,
    spawnSync: () => {
      looks += 1
      // First look sees the live group, the next sees it gone: a co-operating child that honoured
      // SIGTERM must not then be killed.
      return looks <= 1 ? { status: 0, stdout: psRows([[500, 500], [501, 500]]) } : { status: 0, stdout: psRows([[900, 900]]) }
    }
  }
  const result = await drainProcessGroup(500, deps)
  assert.deepEqual(harness.signals, [[500, 'SIGTERM']])
  assert.equal(result.reason, 'terminated')
  assert.equal(result.escalated, false)
})

test('custody is re-proven before SIGKILL, and unknown closure is never reported as empty', async () => {
  const sequence = (tables: Array<{ status: number; stdout: string }>) => {
    const harness = teardownDeps([])
    let looks = 0
    const deps = { ...harness.deps, spawnSync: () => tables[Math.min(looks++, tables.length - 1)] }
    return { harness, deps }
  }
  const live = { status: 0, stdout: psRows([[500, 500], [501, 500]]) }
  const unreadable = { status: 1, stdout: '' }

  // ps stops answering after SIGTERM: the group cannot be shown to be ours, so it is not killed.
  const blind = sequence([live, unreadable])
  const blindResult = await drainProcessGroup(500, blind.deps)
  assert.deepEqual(blind.harness.signals, [[500, 'SIGTERM']])
  assert.equal(blindResult.reason, 'closure_unknown')
  assert.equal(blindResult.survivors, null)

  // The recorded members are gone and the group id now holds something else.
  const recycled = sequence([live, { status: 0, stdout: psRows([[500, 500], [888, 500]]) }])
  const recycledResult = await drainProcessGroup(500, { ...recycled.deps, recordedMembers: new Map([[501, BORN]]), graceMs: 0 })
  assert.deepEqual(recycled.harness.signals, [[500, 'SIGTERM']])
  assert.equal(recycledResult.custody, 'pid_reuse_ambiguous')

  // The final listing after SIGKILL is unreadable: survivors are unknown, not an empty list.
  const lateBlind = sequence([live, live, unreadable])
  const lateResult = await drainProcessGroup(500, { ...lateBlind.deps, graceMs: 0 })
  assert.deepEqual(lateBlind.harness.signals, [[500, 'SIGTERM'], [500, 'SIGKILL']])
  assert.equal(lateResult.reason, 'closure_unknown')
  assert.equal(lateResult.survivors, null)
})

test('however many paths ask, the tree is drained once', async () => {
  let runs = 0
  const drain = createIdempotentDrain(async () => { runs += 1; return { signalled: true } })
  await Promise.all([drain('child-exit'), drain('SIGINT'), drain('stalled')])
  await drain('again')
  assert.equal(runs, 1)
})

// The cases below start the real wrapper, which runs its fixture in a detached process group of its
// own. Inside a supervised campaign that group would sit outside the campaign's sampling, drain and
// reservation, and the wrapper refuses to nest anyway, so these cases are opt-in: they run only when
// CODORQ_TEST_REAL_WRAPPER=1 and the file is not itself under a campaign (for example
// `CODORQ_TEST_REAL_WRAPPER=1 node --import tsx --test tests/test-process-teardown.test.ts`). Each
// fixture wrapper then takes the real host lease with its own full reservation, the preserved host
// reserve included; nothing here overrides the lease directory or the reserves.
const REAL_WRAPPER_SKIP = process.env.CODORQ_TEST_REAL_WRAPPER !== '1'
  ? 'real-wrapper fixtures are opt-in (CODORQ_TEST_REAL_WRAPPER=1)'
  : process.env.CODORQ_TEST_CAMPAIGN_RUN_ID
    ? 'real-wrapper fixtures cannot run inside a supervised campaign'
    : false

// An inherited NODE_TEST_CONTEXT makes the nested runner skip its files entirely, so the fixture
// would prove nothing. Teardown only adopts members seen while the leader is alive, so the fixtures
// sample often enough to see a helper forked a moment before the leader exits, with a projection
// window to match that sampling rate, and a small RSS limit with a reserve that covers it.
function childEnv(extra: Record<string, string>) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CODORQ_TEST_SAMPLE_MS: '100',
    CODORQ_TEST_PROJECTION_SECONDS: '1',
    CODORQ_TEST_MAX_RSS_MB: '1024',
    CODORQ_TEST_CAMPAIGN_RESERVE_MB: '1024',
    ...extra
  }
  delete env.NODE_TEST_CONTEXT
  return env as NodeJS.ProcessEnv
}

function runFixture(source: string, opts: { stallMs?: number; timeoutMs?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-teardown-'))
  const fixture = join(root, 'fixture.test.mjs')
  const pidFile = join(root, 'descendant.pid')
  writeFileSync(fixture, source.replace('__PID_FILE__', pidFile))
  try {
    const result = spawnSync(process.execPath, [
      RUNNER, '--test', `--test-timeout=${opts.timeoutMs ?? 1000}`, fixture
    ], {
      encoding: 'utf8',
      timeout: 40_000,
      env: childEnv({
        CODORQ_TEST_STALL_MS: String(opts.stallMs ?? 2000),
        CODORQ_TEST_TEARDOWN_GRACE_MS: '500'
      })
    })
    const descendantPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : null
    return { result, descendantPid }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const isAlive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch { return false }
}

async function waitUntil<T>(probe: () => T | null, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = probe()
    if (value !== null && value !== undefined) return value
    await sleep(25)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const FORK_AND_WEDGE = `
import test from 'node:test'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
test('forks a helper and then wedges', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  writeFileSync('__PID_FILE__', String(child.pid))
  await new Promise(() => {})
})
`

/**
 * Start the real wrapper on a run that forks a recorded descendant and then wedges, and wait until
 * that descendant exists. The signal cases need a live wrapper that genuinely owns a tree; a mocked
 * drain cannot show that the handlers are registered, that teardown finishes before exit, or that
 * the reported status survives the child's own death (finding ded69081).
 */
async function startWedgedWrapper() {
  const root = mkdtempSync(join(tmpdir(), 'codorq-teardown-signal-'))
  const fixture = join(root, 'fixture.test.mjs')
  const pidFile = join(root, 'descendant.pid')
  writeFileSync(fixture, FORK_AND_WEDGE.replace('__PID_FILE__', pidFile))
  const wrapper = spawn(process.execPath, [RUNNER, '--test', '--test-timeout=60000', fixture], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // The stall watchdog is disabled by a long window so each case proves its own signal path
    // rather than racing the wedged-run teardown already covered above.
    env: childEnv({ CODORQ_TEST_STALL_MS: '600000', CODORQ_TEST_TEARDOWN_GRACE_MS: '500' })
  })
  let stderr = ''
  wrapper.stderr.on('data', (chunk) => { stderr += String(chunk) })
  wrapper.stdout.on('data', () => {})
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    wrapper.on('exit', (code, signal) => resolve({ code, signal }))
  })
  const descendantPid = await waitUntil(
    () => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : null),
    20_000,
    'the run to fork its descendant'
  )
  return {
    wrapper,
    descendantPid,
    exited,
    stderr: () => stderr,
    cleanup: () => {
      try { process.kill(descendantPid, 'SIGKILL') } catch { /* already gone */ }
      try { process.kill(wrapper.pid!, 'SIGKILL') } catch { /* already gone */ }
      rmSync(root, { recursive: true, force: true })
    }
  }
}

for (const [signal, expectedStatus] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
  test(`${signal} to the wrapper drains the tree and reports 128 plus the signal`, { skip: REAL_WRAPPER_SKIP }, async () => {
    const run = await startWedgedWrapper()
    try {
      assert.equal(isAlive(run.descendantPid), true, 'the descendant is running before the signal')
      process.kill(run.wrapper.pid!, signal)

      const outcome = await Promise.race([
        run.exited,
        sleep(20_000).then(() => { throw new Error(`${signal} did not end the wrapper`) })
      ])
      // The wrapper reports the signal that ended it, not the SIGKILL teardown itself sent to the
      // child, and not the child's own death.
      assert.equal(outcome.code, expectedStatus, `${signal} exit status`)
      assert.match(run.stderr(), /drained owned test process group/)

      for (let attempt = 0; attempt < 60 && isAlive(run.descendantPid); attempt += 1) await sleep(50)
      assert.equal(isAlive(run.descendantPid), false, `${signal} leaves no descendant behind`)
    } finally {
      run.cleanup()
    }
  })
}

test('a wedged run with a descendant is torn down, tree and all', { skip: REAL_WRAPPER_SKIP }, async () => {
  // The reported incident: the test file never finishes, so the runner waits forever and whatever
  // the test forked stays alive with it.
  const { result, descendantPid } = runFixture(`
import test from 'node:test'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
test('forks a helper and then wedges', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  writeFileSync('__PID_FILE__', String(child.pid))
  await new Promise(() => {})
})
`)
  assert.equal(result.error, undefined, result.stderr)
  assert.match(result.stderr, /tearing down the wedged run|drained owned test process group/)
  assert.ok(descendantPid, 'fixture recorded its descendant')
  // The pid is reaped asynchronously after SIGKILL; allow the OS a moment.
  for (let attempt = 0; attempt < 40 && isAlive(descendantPid!); attempt += 1) await sleep(50)
  assert.equal(isAlive(descendantPid!), false, 'the forked helper does not outlive the run')
})

test('a run keeps its own exit reason, and still drains what it forked', { skip: REAL_WRAPPER_SKIP }, async () => {
  const clean = runFixture(`
import test from 'node:test'
test('passes and leaves nothing running', () => {})
`)
  assert.equal(clean.result.status, 0, clean.result.stderr)

  // Forking a helper that outlives the test body keeps the run alive, so the runner's watchdog
  // fails it on purpose rather than hiding a leaked handle. That verdict is preserved, and the
  // helper is drained regardless.
  const leaked = runFixture(`
import test from 'node:test'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
test('forks a helper that outlives the test body', () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  writeFileSync('__PID_FILE__', String(child.pid))
})
`)
  assert.notEqual(leaked.result.status, 0, 'a leaked handle stays an explicit failure')
  assert.ok(leaked.descendantPid, 'fixture recorded its descendant')
  for (let attempt = 0; attempt < 40 && isAlive(leaked.descendantPid!); attempt += 1) await sleep(50)
  assert.equal(isAlive(leaked.descendantPid!), false, 'the forked helper is drained anyway')

  const failing = runFixture(`
import test from 'node:test'
import assert from 'node:assert/strict'
test('fails', () => assert.fail('intentional teardown fixture'))
`)
  assert.equal(failing.result.status, 1, 'the failure of the run itself is what the caller sees')
  assert.match(failing.result.stdout, /intentional teardown fixture/)
})

test('without the wrapper the same wedged run strands its descendant', async () => {
  // The incident this task exists for, reproduced deterministically: kill the runner the way an
  // impatient caller does and the tree it forked keeps going. This is what makes the wrapper's
  // teardown assertion above meaningful rather than vacuous.
  const root = mkdtempSync(join(tmpdir(), 'codorq-teardown-raw-'))
  const fixture = join(root, 'fixture.test.mjs')
  const pidFile = join(root, 'descendant.pid')
  writeFileSync(fixture, `
import test from 'node:test'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
test('forks a helper and then wedges', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))
  await new Promise(() => {})
})
`)
  let descendantPid: number | null = null
  try {
    spawnSync(process.execPath, ['--test', '--test-timeout=1000', fixture], {
      encoding: 'utf8',
      timeout: 4000,
      env: childEnv({})
    })
    descendantPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : null
    assert.ok(descendantPid, 'fixture recorded its descendant')
    await sleep(300)
    assert.equal(isAlive(descendantPid!), true, 'the unwrapped runner leaves its forked helper behind')
  } finally {
    // This test deliberately creates the orphan it is describing, so it owns cleaning it up.
    if (descendantPid) { try { process.kill(descendantPid, 'SIGKILL') } catch { /* already gone */ } }
    rmSync(root, { recursive: true, force: true })
  }
})

test('a process outside the run keeps running', { skip: REAL_WRAPPER_SKIP }, async () => {
  // Ownership is the process group. A dev server or the shared runtime is in its own, so teardown
  // cannot select it however wedged the test run is.
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    detached: true
  })
  bystander.unref()
  try {
    const { result } = runFixture(`
import test from 'node:test'
test('wedges', async () => { await new Promise(() => {}) })
`)
    assert.equal(result.error, undefined, result.stderr)
    await sleep(200)
    assert.equal(isAlive(bystander.pid!), true, 'an unrelated process group survives the teardown')
  } finally {
    try { process.kill(-bystander.pid!, 'SIGKILL') } catch { /* already gone */ }
  }
})

test('the stall threshold leaves generous slack for a slow but working run', () => {
  const source = readFileSync(new URL('../scripts/run-tests.mjs', import.meta.url), 'utf8')
  // A legitimate file on a loaded machine has been seen spending many minutes on a 60s budget, so
  // the wedged-run watchdog must not be a tight multiple of the per-test timeout. Killing a working
  // run would be worse than reaping a wedged one a little later.
  assert.match(source, /const STALL_TIMEOUT_MULTIPLE = 3/)
  assert.match(source, /const MIN_STALL_MS = 180_000/)
  const testTimeoutMs = 60_000
  const graceMs = 5_000
  const stallMs = Math.max(testTimeoutMs * 3 + graceMs, 180_000)
  assert.ok(stallMs >= 180_000, 'the default watchdog waits at least three minutes of silence')
})

test('the process-group listing reports what ps can and cannot answer', () => {
  const readable = listProcessGroupMembers(500, { spawnSync: psTable([[500, 500], [7, 9]]) } as any)
  assert.deepEqual(readable, { readable: true, pids: [500], members: [{ pid: 500, birth: BORN }] })
  const unreadable = listProcessGroupMembers(500, { spawnSync: () => ({ status: 1, stdout: '' }) } as any)
  assert.deepEqual(unreadable, { readable: false, pids: [], members: [] })
  // A probe that timed out, or a table with a malformed row, is unknown rather than a smaller table.
  const timedOut = listProcessGroupMembers(500, { spawnSync: () => ({ status: null, error: new Error('ETIMEDOUT'), stdout: '' }) } as any)
  assert.equal(timedOut.readable, false)
  const truncated = listProcessGroupMembers(500, { spawnSync: () => ({ status: 0, stdout: `${psRows([[500, 500]])}\n501 500` }) } as any)
  assert.equal(truncated.readable, false)
  // The real table must be answerable on this machine, or every guard above degrades to a refusal.
  const live = listProcessGroupMembers(process.pid, { spawnSync } as any)
  assert.equal(live.readable, true)
})
