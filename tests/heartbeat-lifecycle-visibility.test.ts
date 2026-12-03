import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { decidePresenceMode, PRESENCE_DECISION_REGISTER, PRESENCE_DECISION_SHORT_CIRCUIT } from '../scripts/lib/session-presence-decision.mjs'

/**
 * Task b4b34f36: heartbeat lifecycle and fleet-report totality.
 *
 * Live incident: after a runtime restart the in-memory channel registrations were
 * gone, every daemon's next beat failed, and stopOnFailedBeat() silently exited the
 * daemon while its watched agent process was alive -- permanently ending the
 * session-touch that feeds roster liveness. The Stop-hook short-circuit then never
 * re-registered (the row still looked healthy), so 4 of 6 live agents aged out of
 * the roster. Separately, one pane's daemon kept refreshing a superseded agent id
 * (560) because a re-registration spawns a new daemon without reaping the prior
 * one, and the 554(rotate) -> 560(bindings-replaced) expiry chain was hidden by
 * the deliberate-exit filter, leaving a live pane with no row on any surface.
 *
 * No live agent, daemon or DB is touched: daemons are spawned against a stub dist
 * in a temp root, watch-pids are this test's own children, and the DB is a temp DB.
 */

const SHORT_TTL = 5_000

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    agentHeartbeatTtlMs: SHORT_TTL
  } as any)
  return { db, service }
}

// ---------------------------------------------------------------------------
// Part 1: report totality (AC2/AC3)
// ---------------------------------------------------------------------------

test('an expired rotate -> bindings-replaced chain with no live replacement surfaces both links', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-chain-visible'
    service.upsertWorkspace({ id: wsId, title: 'Chain Visible', paths: ['/tmp/ws-chain-visible'] })
    const a = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'chain-a', metadata: { nonTerminal: true }
    })
    const b = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'chain-b', metadata: { nonTerminal: true }
    })
    const now = new Date().toISOString()
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired', exit_reason = 'rotate', expires_at = ?, metadata_json = json_set(coalesce(metadata_json,'{}'), '$.replacedByAgentId', ?) WHERE id = ?`)
      .run(now, b.id, a.id)
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired', exit_reason = 'bindings-replaced', expires_at = ? WHERE id = ?`)
      .run(now, b.id)

    const report = await service.workspaceIdleReport(wsId)
    const diagnosticById = new Map((report.nonDispatchableDiagnostics || []).map((entry) => [entry.agentId, entry]))
    const aDiag = diagnosticById.get(a.id)
    const bDiag = diagnosticById.get(b.id)
    assert.equal(aDiag?.reason, 'expired', 'the rotated-out link must surface when its replacement is not live')
    assert.ok(aDiag?.details?.includes('rotate'), 'details must carry the literal exit reason')
    assert.ok(aDiag?.details?.includes(b.id), 'details must name the dead replacement')
    assert.equal(bDiag?.reason, 'expired', 'the bindings-replaced link must surface too')
    assert.ok(bDiag?.details?.includes('bindings-replaced'))
  } finally {
    await db.close()
  }
})

test('a rotate expiry whose replacement is live and visible stays hidden (fence)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-chain-hidden'
    service.upsertWorkspace({ id: wsId, title: 'Chain Hidden', paths: ['/tmp/ws-chain-hidden'] })
    const prior = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'hidden-prior', metadata: { nonTerminal: true }
    })
    const replacement = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'hidden-replacement', metadata: { nonTerminal: true }
    })
    const now = new Date().toISOString()
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired', exit_reason = 'rotate', expires_at = ?, metadata_json = json_set(coalesce(metadata_json,'{}'), '$.replacedByAgentId', ?) WHERE id = ?`)
      .run(now, replacement.id, prior.id)

    const report = await service.workspaceIdleReport(wsId)
    assert.ok(
      !(report.nonDispatchableDiagnostics || []).some((entry) => entry.agentId === prior.id),
      'a deliberate rotation with a live successor is not a reporting gap'
    )
    assert.ok(report.idleAgents.some((agent) => agent.id === replacement.id), 'the successor is visible')
  } finally {
    await db.close()
  }
})

test('a row in an unknown status surfaces as not_reported with its literal status', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-unknown-status'
    service.upsertWorkspace({ id: wsId, title: 'Unknown Status', paths: ['/tmp/ws-unknown-status'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'unknown-live', metadata: { nonTerminal: true }
    })
    db.raw().prepare(`UPDATE agent_instances SET status = 'hibernated' WHERE id = ?`).run(agent.id)

    const report = await service.workspaceIdleReport(wsId)
    const diag = (report.nonDispatchableDiagnostics || []).find((entry) => entry.agentId === agent.id)
    assert.equal(diag?.reason, 'not_reported', 'an unknown status must not fall out of every bucket')
    assert.ok(diag?.details?.includes('hibernated'), 'details must carry the literal status string')
  } finally {
    await db.close()
  }
})

test('an expired agent reclaimed through registration appears in idleAgents again', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-reclaim-idle'
    service.upsertWorkspace({ id: wsId, title: 'Reclaim Idle', paths: ['/tmp/ws-reclaim-idle'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'reclaim-live', metadata: { nonTerminal: true }
    })
    const stale = new Date(Date.now() - 60_000).toISOString()
    db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(stale, agent.id)
    db.raw().prepare('UPDATE sessions SET pid = NULL, updated_at = ? WHERE id = ?').run(stale, 'reclaim-live')
    await service.expireAllStaleAgents()

    const revived = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'reclaim-live-2',
      priorAgentId: agent.id, metadata: { nonTerminal: true }
    })
    // Asserting only that agent_brief_get resolves the id is what let the live
    // symptom survive the 857d99a3 fix; the roster is the surface that matters.
    const report = await service.workspaceIdleReport(wsId)
    assert.ok(
      report.idleAgents.some((entry) => entry.id === revived.id),
      'the re-registered agent must be visible in idleAgents, not merely resolvable'
    )
  } finally {
    await db.close()
  }
})

// ---------------------------------------------------------------------------
// Part 2: daemon lifecycle (real daemon script, stub dist, own child watch-pids)
// ---------------------------------------------------------------------------

function buildDaemonRoot(behavior: { heartbeatOk: boolean; touched?: boolean; heartbeatHangs?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-hb-daemon-'))
  const scriptsDir = join(root, 'scripts')
  const distDir = join(root, 'dist')
  mkdirSync(scriptsDir, { recursive: true })
  mkdirSync(distDir, { recursive: true })
  const repoRoot = join(import.meta.dirname ?? __dirname, '..')
  copyFileSync(join(repoRoot, 'scripts', 'channel-presence-heartbeat.mjs'), join(scriptsDir, 'channel-presence-heartbeat.mjs'))
  // Keep the daemon's full helper closure, including provider-process.mjs. A partial copy can
  // fail before the first tick and misreport a module-load error as a lifecycle assertion failure.
  cpSync(join(repoRoot, 'scripts', 'lib'), join(scriptsDir, 'lib'), { recursive: true })
  const stubLog = join(root, 'stub-invocations.log')
  writeFileSync(join(distDir, 'index.js'), `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const argv = process.argv.slice(2)
appendFileSync(${JSON.stringify(stubLog)}, argv.join('\\u0001') + '\\n')
const subcommand = argv[0]
if (subcommand === 'channel-heartbeat') {
  ${behavior.heartbeatHangs
    ? 'setTimeout(() => process.exit(0), 60000)'
    : `process.stdout.write(JSON.stringify({ ok: ${behavior.heartbeatOk}, result: { ok: ${behavior.heartbeatOk} } })); process.exit(0)`}
} else if (subcommand === 'channel-register') {
  process.stdout.write(JSON.stringify({ registration: { registrationId: 'fresh-reg-' + Date.now(), heartbeatIntervalMs: 30000 } }))
  process.exit(0)
} else if (subcommand === 'session-touch') {
  process.stdout.write(JSON.stringify({ ok: true, touched: ${behavior.touched === false ? 'false' : 'true'} }))
  process.exit(0)
} else {
  process.exit(0)
}
`)
  return { root, scriptsDir, stubLog }
}

function readInvocations(stubLog: string): string[][] {
  if (!existsSync(stubLog)) return []
  return readFileSync(stubLog, 'utf-8').split('\n').filter((line) => line.trim()).map((line) => line.split(''))
}

function spawnDaemon(scriptsDir: string, extraArgs: string[]) {
  return spawn(process.execPath, [
    join(scriptsDir, 'channel-presence-heartbeat.mjs'),
    '--registration-id', 'stale-reg-1',
    '--session-id', 'sess-daemon-test',
    '--agent-id', 'claude-hbtest-1',
    '--agent-family', 'claude',
    '--topic', 'agents/presence',
    '--interval-ms', '150',
    ...extraArgs
  ], { stdio: 'ignore', env: {
    ...process.env,
    CODORQ_SESSION_PRESENCE_PS: providerPsForFixture({
      scriptsDir, run: 'daemon', sessionId: 'sess-daemon-test',
      psBin: join(scriptsDir, 'no-such-ownership-ps'),
      probeLog: join(scriptsDir, 'process-probes.jsonl')
    })
  } })
}

test('a failed beat with a live watch-pid re-registers and keeps the daemon and session-touch alive', async () => {
  const { scriptsDir, stubLog } = buildDaemonRoot({ heartbeatOk: false })
  const daemon = spawnDaemon(scriptsDir, ['--watch-pid', String(process.pid)])
  try {
    await waitForInvocations(
      stubLog,
      (seen) => seen.includes('channel-register') && seen.filter((cmd) => cmd === 'session-touch').length >= 2
    )
    assert.equal(daemon.exitCode, null, 'the daemon must not exit on failed beats while the watched process is alive')
    const invocations = readInvocations(stubLog)
    const commands = invocations.map((argv) => argv[0])
    assert.ok(commands.filter((cmd) => cmd === 'session-touch').length >= 2, 'session-touch must keep running across failed beats')
    assert.ok(commands.includes('channel-register'), 'a failed beat must trigger a channel re-register')
    const reg = invocations.find((argv) => argv[0] === 'channel-register')!
    assert.equal(reg[reg.indexOf('--agent') + 1], 'claude')
    assert.equal(reg[reg.indexOf('--topic') + 1], 'agents/presence')
  } finally {
    daemon.kill('SIGKILL')
  }
})

test('a dead watch-pid still retires the daemon (dead-man switch fence)', async () => {
  const { scriptsDir } = buildDaemonRoot({ heartbeatOk: true })
  const shortLived = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 50)'], { stdio: 'ignore' })
  await new Promise((resolve) => shortLived.on('exit', resolve))
  const daemon = spawnDaemon(scriptsDir, ['--watch-pid', String(shortLived.pid)])
  try {
    const exited = await Promise.race([
      new Promise((resolve) => daemon.on('exit', () => resolve(true))),
      delay(3_000).then(() => false)
    ])
    assert.equal(exited, true, 'a daemon whose watched process is gone must exit')
  } finally {
    if (daemon.exitCode === null) daemon.kill('SIGKILL')
  }
})

// ---------------------------------------------------------------------------
// Part 3: presence-decision gate (unit)
// ---------------------------------------------------------------------------

const HEALTHY_CACHED_STATE = {
  registrationId: 'reg-1',
  agentId: 'claude-x-1',
  workspaceId: 'ws-x'
}

test('a healthy row with a dead recorded daemon forces a full re-register', () => {
  assert.equal(
    decidePresenceMode({
      source: 'post-response',
      cachedState: HEALTHY_CACHED_STATE,
      heartbeatDaemonAlive: false,
      checkLiveness: () => true
    }),
    PRESENCE_DECISION_REGISTER
  )
})

test('a live recorded daemon and an unmeasured one keep the short-circuit (fence)', () => {
  for (const heartbeatDaemonAlive of [true, undefined]) {
    assert.equal(
      decidePresenceMode({
        source: 'post-response',
        cachedState: HEALTHY_CACHED_STATE,
        heartbeatDaemonAlive,
        checkLiveness: () => true
      }),
      PRESENCE_DECISION_SHORT_CIRCUIT
    )
  }
})

// ---------------------------------------------------------------------------
// Part 4: hook reaps the previous daemon on re-registration (dedupe / rebind)
// ---------------------------------------------------------------------------

function buildHookRoot() {
  const root = mkdtempSync(join(tmpdir(), 'codorq-hb-hook-'))
  const scriptsDir = join(root, 'scripts')
  const libDir = join(scriptsDir, 'lib')
  const distDir = join(root, 'dist')
  const stateDir = join(root, 'state')
  mkdirSync(libDir, { recursive: true })
  mkdirSync(distDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const repoRoot = join(import.meta.dirname ?? __dirname, '..')
  copyFileSync(join(repoRoot, 'scripts', 'session-channel-presence.mjs'), join(scriptsDir, 'session-channel-presence.mjs'))
  copyFileSync(join(repoRoot, 'scripts', 'channel-presence-heartbeat.mjs'), join(scriptsDir, 'channel-presence-heartbeat.mjs'))
  // The whole directory, not a hand-listed subset. The previous list named twelve modules and
  // skipped anything it could not find, so when the SessionEnd budget work added
  // `lib/session-end-budget.mjs` to session-channel-presence.mjs's imports the fixture kept
  // building a root that was missing it — and the failure surfaced as an ERR_MODULE_NOT_FOUND
  // from a spawned hook, nowhere near the list that caused it. A directory copy cannot go stale
  // when a new helper is imported, and it cannot skip one silently.
  cpSync(join(repoRoot, 'scripts', 'lib'), libDir, { recursive: true })
  const stubLog = join(root, 'stub-invocations.log')
  writeFileSync(join(distDir, 'index.js'), `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
const argv = process.argv.slice(2)
appendFileSync(${JSON.stringify(stubLog)}, argv.join('\\u0001') + '\\n')
const subcommand = argv[0]
if (subcommand === 'channel-register') {
  process.stdout.write(JSON.stringify({ registration: { registrationId: 'reg-' + Math.random().toString(16).slice(2, 8), heartbeatIntervalMs: 30000 } }))
} else if (subcommand === 'channel-heartbeat') {
  process.stdout.write(JSON.stringify({ ok: true, result: { ok: true } }))
} else if (subcommand === 'session-touch') {
  process.stdout.write(JSON.stringify({ ok: true }))
} else if (subcommand === 'workspace-my-work') {
  process.stdout.write(JSON.stringify({ ok: true }))
} else if (subcommand === 'agent-register') {
  process.stdout.write(JSON.stringify({ agent: { id: 'claude-hbtest-' + (process.env.HOOK_RUN || '1') } }))
} else if (subcommand === 'workspace-resolve') {
  process.stdout.write(JSON.stringify({ ok: true, workspace: null }))
}
process.exit(0)
`)
  return { root, scriptsDir, stateDir, stubLog }
}

function providerPsForFixture(input: { scriptsDir: string; run: string; sessionId: string; psBin: string; probeLog: string }): string {
  // Startup provider admission and recorded-daemon ownership are different probes. The watched
  // process is this fixture's Node parent, so model its Claude/native-session command explicitly;
  // never let that answer vouch for a daemon PID. Every other query keeps the sibling's original
  // proving, denied or missing ownership probe, including probes made by the spawned heartbeat.
  const providerPs = join(input.scriptsDir, `provider-and-daemon-ps-${input.run}.mjs`)
  const probeLog = input.probeLog
  writeFileSync(providerPs, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const args = process.argv.slice(2)
const pid = args[args.indexOf('-p') + 1]
const provider = args.length === 4 && args[0] === '-o' && args[1] === 'command='
  && args[2] === '-p' && pid === ${JSON.stringify(String(process.pid))}
appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ pid, purpose: provider ? 'provider' : 'ownership' }) + '\\n')
if (provider) {
  process.stdout.write(${JSON.stringify('claude --session-id ' + input.sessionId + '\n')})
  process.exit(0)
}
const result = spawnSync(${JSON.stringify(input.psBin)}, args, { encoding: 'utf-8' })
process.stdout.write(result.stdout || '')
process.stderr.write(result.stderr || '')
process.exit(result.status ?? 1)
`, { mode: 0o755 })
  return providerPs
}

function runHook(input: { scriptsDir: string; stateDir: string; run: string; sessionId: string; psBin: string }) {
  const providerPs = providerPsForFixture({ ...input, probeLog: join(input.stateDir, 'process-probes.jsonl') })
  const baseEnv = { ...process.env }
  delete baseEnv.TMUX
  delete baseEnv.TMUX_PANE
  delete baseEnv.WEZTERM_PANE
  return spawnSync(
    process.execPath,
    [join(input.scriptsDir, 'session-channel-presence.mjs'), '--agent', 'claude', '--mode', 'start'],
    {
      cwd: join(input.scriptsDir, '..'),
      input: JSON.stringify({ sessionId: input.sessionId, source: 'startup', pid: process.pid }),
      env: {
        ...baseEnv,
        CODORQ_CHANNEL_STATE_DIR: input.stateDir,
        CODORQ_CHANNEL_INBOX_ENABLED: '0',
        HOOK_RUN: input.run,
        CODORQ_SESSION_PRESENCE_PS: providerPs
      },
      encoding: 'utf-8'
    }
  )
}

function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Reaping is asynchronous: the hook signals the superseded daemon and the OS clears it whenever it
// next schedules. A fixed sleep measured machine load rather than behaviour and failed a full
// parallel suite at 400ms. Polling asserts the same production rule - the old daemon must die -
// without pinning how fast the machine has to be.
async function waitForFile(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return
    await delay(25)
  }
  throw new Error(`expected ${path} to be written within ${timeoutMs}ms`)
}

/**
 * Polls the stub log until the daemon has actually done the thing, instead of sleeping long enough
 * that it probably has. A fixed wait encodes an assumption about how fast this machine schedules a
 * child process, which is false exactly when the suite is busy: finding 07d36410 caught the
 * unacknowledged-tick assertion failing under concurrent load and passing standalone moments later.
 * Polling asserts the same property and is simply slower to conclude on a slow host.
 */
async function waitForInvocations(
  stubLog: string,
  predicate: (commands: string[]) => boolean,
  timeoutMs = 20_000
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs
  let commands = readInvocations(stubLog).map((argv) => argv[0])
  while (Date.now() < deadline) {
    if (predicate(commands)) return commands
    await delay(25)
    commands = readInvocations(stubLog).map((argv) => argv[0])
  }
  return commands
}

async function waitForPidExit(pid: number, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidRunning(pid)) return true
    await delay(50)
  }
  return !isPidRunning(pid)
}

// Ownership is established by asking `ps` what a recorded pid is running, and since finding
// 2baa7cfb a pid whose ownership cannot be read is deliberately never signalled. That makes the
// ambient `ps` a precondition of this test rather than an incidental detail: in an environment
// where it cannot answer, the correct production behaviour is to skip the reap, and the test would
// otherwise report that as a bare 15-second timeout with no indication why. This states the
// precondition up front and, on failure, says which of the three possible causes it was.
function probeAmbientPs(pid: number): { readable: boolean; command: string; status: number | null } {
  const result = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf-8' })
  const command = String(result.stdout || '').trim()
  return { readable: (result.status ?? 1) === 0 && command.length > 0, command, status: result.status }
}

/**
 * `kill(pid, 0)` succeeds for a zombie as well as for a live process, so on its own it cannot tell
 * "the daemon ignored the signal" from "the daemon exited and its status was never reaped". The
 * process state separates them: Z is a corpse, and a corpse has stopped refreshing anything, which
 * is the property the reap actually exists to guarantee.
 */
function processState(pid: number): string {
  const result = spawnSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf-8' })
  if ((result.status ?? 1) !== 0) return 'unreadable'
  const state = String(result.stdout || '').trim()
  return state || 'unreadable'
}

function reapDiagnosis(pid: number): string {
  const probe = probeAmbientPs(pid)
  const state = processState(pid)
  return [
    `recorded pid ${pid}`,
    `kill(pid,0) says ${isPidRunning(pid) ? 'alive' : 'gone'}`,
    state.startsWith('Z')
      ? `process state ${state} - a ZOMBIE, so the signal was delivered and the daemon did exit; this is an unreaped exit status, not a surviving daemon`
      : `process state ${state}`,
    `ps exit ${probe.status}`,
    probe.readable
      ? `ps command ${JSON.stringify(probe.command)}; owned=${probe.command.includes('channel-presence-heartbeat.mjs')}`
      : 'ps could not read the command, so the hook correctly refused to signal an unprovable pid'
  ].join('; ')
}

test('a re-registration reaps the previous daemon instead of stacking a second one', async () => {
  const { scriptsDir, stateDir } = buildHookRoot()
  const sessionId = 'sess-dedupe-1'
  const statePath = join(stateDir, `claude-${sessionId}.json`)

  // This test covers the ps-proven ownership path, so it needs a ps that can answer -- but it must
  // not need the *host's* ps. The machine's own ps is not a property of the code under test: where
  // it is denied or sandboxed (the eaa8df88 sandbox exits 127) an ambient precondition turns "this
  // environment cannot look" into a red test, which is what happened in the review worktree.
  //
  // The stub answers from the fixture's own state file: it claims a command line only for the pid
  // the fixture actually recorded as its daemon, and exits 1 for anything else. That is a real
  // ownership proof rather than a rubber stamp -- the hook still refuses to signal a pid it cannot
  // prove it owns, and the sibling tests below still cover the denied and broken probes.
  const provingPs = join(scriptsDir, 'proving-ps.mjs')
  writeFileSync(provingPs, `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const pid = process.argv[process.argv.indexOf('-p') + 1]
let recorded = null
try {
  recorded = String(JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf-8')).heartbeatPid)
} catch {}
if (recorded && pid === recorded) {
  process.stdout.write('node ' + ${JSON.stringify(join(scriptsDir, 'channel-presence-heartbeat.mjs'))} + ' --session ${sessionId}\\n')
  process.exit(0)
}
process.exit(1)
`, { mode: 0o755 })

  const spawnedPids: number[] = []
  try {
    const first = runHook({ scriptsDir, stateDir, run: '1', sessionId, psBin: provingPs })
    assert.equal(first.status, 0, `first hook run must succeed: ${first.stderr}`)
    const firstState = JSON.parse(readFileSync(statePath, 'utf-8'))
    const firstDaemonPid = Number(firstState.heartbeatPid)
    spawnedPids.push(firstDaemonPid)
    assert.ok(firstDaemonPid > 0, 'first run must record its daemon pid')
    assert.ok(isPidRunning(firstDaemonPid), 'first daemon must be alive before the second run')

    const second = runHook({ scriptsDir, stateDir, run: '2', sessionId, psBin: provingPs })
    assert.equal(second.status, 0, `second hook run must succeed: ${second.stderr}`)
    const secondState = JSON.parse(readFileSync(statePath, 'utf-8'))
    const secondDaemonPid = Number(secondState.heartbeatPid)
    spawnedPids.push(secondDaemonPid)
    assert.ok(secondDaemonPid > 0 && secondDaemonPid !== firstDaemonPid, 'second run must spawn a fresh daemon')

    const reaped = await waitForPidExit(firstDaemonPid)
    assert.equal(
      reaped,
      true,
      `the superseded daemon must be reaped, not left refreshing a stale identity (${reapDiagnosis(firstDaemonPid)})`
    )
    assert.equal(isPidRunning(secondDaemonPid), true, 'the fresh daemon must be the one left running')
  } finally {
    // Cleanup must not depend on assertions passing: a failed run leaked a live
    // daemon with --watch-pid 0 that outlived the test by hours (finding 1b544e26).
    for (const pid of spawnedPids) {
      try {
        if (pid > 0 && isPidRunning(pid)) process.kill(pid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
  }
})

// Reaping decides whether to signal a recorded pid by asking `ps` what that pid is running, so a
// recycled pid belonging to an innocent process is never killed. The retry that carries a
// transiently failed probe through is pinned in tests/presence-process-ownership.test.ts; what the
// hook has to prove is the other half - that a probe which never answers ends in no signal at all.
test('a superseded daemon is still reaped where ps is denied outright (finding eaa8df88)', async () => {
  const { scriptsDir, stateDir } = buildHookRoot()
  const sessionId = 'sess-dedupe-no-ps'
  const statePath = join(stateDir, `claude-${sessionId}.json`)
  // The reviewer's sandbox, reproduced: `ps -o command= -p $$` exits 127 with
  // "operation not permitted: ps". Ownership can never be read there, and while ps was the only
  // evidence the fail-closed rule left duplicate daemons stacking forever. The daemon's own
  // liveness record is what makes the reap possible without weakening that rule.
  const deniedPs = join(scriptsDir, 'denied-ps.sh')
  writeFileSync(deniedPs, '#!/bin/sh\necho "operation not permitted: ps" >&2\nexit 127\n', { mode: 0o755 })

  const spawnedPids: number[] = []
  try {
    const first = runHook({ scriptsDir, stateDir, run: '1', sessionId, psBin: deniedPs })
    assert.equal(first.status, 0, `first hook run must succeed: ${first.stderr}`)
    const firstDaemonPid = Number(JSON.parse(readFileSync(statePath, 'utf-8')).heartbeatPid)
    spawnedPids.push(firstDaemonPid)
    assert.ok(firstDaemonPid > 0 && isPidRunning(firstDaemonPid), 'first daemon must be alive')

    // The record is what proves ownership, so its presence is asserted rather than assumed.
    const livenessPath = statePath.replace(/\.json$/, '.heartbeat.live.json')
    await waitForFile(livenessPath)
    assert.equal(
      Number(JSON.parse(readFileSync(livenessPath, 'utf-8')).pid),
      firstDaemonPid,
      'the daemon must record its own pid as ps-free ownership evidence'
    )

    const second = runHook({ scriptsDir, stateDir, run: '2', sessionId, psBin: deniedPs })
    assert.equal(second.status, 0, `second hook run must succeed: ${second.stderr}`)
    const secondDaemonPid = Number(JSON.parse(readFileSync(statePath, 'utf-8')).heartbeatPid)
    spawnedPids.push(secondDaemonPid)
    assert.ok(secondDaemonPid > 0 && secondDaemonPid !== firstDaemonPid, 'second run must spawn a fresh daemon')

    assert.equal(
      await waitForPidExit(firstDaemonPid),
      true,
      `a denied ps must not stop the reap when the runtime has its own evidence (${reapDiagnosis(firstDaemonPid)})`
    )
    assert.equal(isPidRunning(secondDaemonPid), true, 'the fresh daemon must be the one left running')
  } finally {
    for (const pid of spawnedPids) {
      try {
        if (pid > 0 && isPidRunning(pid)) process.kill(pid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
  }
})

test('a recorded pid whose ownership can never be read is left alone, not signalled', async () => {
  const { scriptsDir, stateDir } = buildHookRoot()
  const sessionId = 'sess-dedupe-recycled-pid'
  const statePath = join(stateDir, `claude-${sessionId}.json`)
  // Nothing on this path can establish ownership, which is what a denied or missing ps looks like.
  const brokenPs = join(scriptsDir, 'no-such-ps-binary')
  // The pid in channel state may have been recycled after the prior daemon exited, so an
  // unprovable pid must never be treated as Codorq-owned: this stands in for whatever unrelated
  // process the OS handed that number to.
  const innocent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const innocentPid = innocent.pid ?? 0

  const spawnedPids: number[] = [innocentPid]
  try {
    assert.ok(innocentPid > 0 && isPidRunning(innocentPid), 'the unrelated process must be alive')

    const first = runHook({ scriptsDir, stateDir, run: '1', sessionId, psBin: brokenPs })
    assert.equal(first.status, 0, `first hook run must succeed: ${first.stderr}`)
    const state = JSON.parse(readFileSync(statePath, 'utf-8'))
    spawnedPids.push(Number(state.heartbeatPid))
    state.heartbeatPid = innocentPid
    writeFileSync(statePath, JSON.stringify(state))

    const second = runHook({ scriptsDir, stateDir, run: '2', sessionId, psBin: brokenPs })
    assert.equal(second.status, 0, `second hook run must succeed: ${second.stderr}`)
    spawnedPids.push(Number(JSON.parse(readFileSync(statePath, 'utf-8')).heartbeatPid))

    const probes = readFileSync(join(stateDir, 'process-probes.jsonl'), 'utf-8')
      .trim().split('\n').map((line) => JSON.parse(line))
    assert.ok(
      probes.some((probe) => probe.pid === String(innocentPid) && probe.purpose === 'ownership'),
      'registration must reach the unreadable ownership probe for the unrelated recorded pid'
    )

    assert.equal(
      await waitForPidExit(innocentPid, 2_000),
      false,
      'an unprovable recorded pid must not be signalled - it may belong to an unrelated process'
    )
  } finally {
    for (const pid of spawnedPids) {
      try {
        if (pid > 0 && isPidRunning(pid)) process.kill(pid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
  }
})

// ---------------------------------------------------------------------------
// Part 5: poisoned-session liveness touch (finding 8422d5d4)
// ---------------------------------------------------------------------------

test('a session shared by a live active row and non-reactivatable ghosts still accepts liveness touches', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-poisoned-live'
    service.upsertWorkspace({ id: wsId, title: 'Poisoned Live', paths: ['/tmp/ws-poisoned-live'] })
    const live = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'shared-sess', metadata: { nonTerminal: true }
    })
    const ghost = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'ghost-sess', metadata: { nonTerminal: true }
    })
    db.raw().prepare(`UPDATE agent_instances SET session_id = 'shared-sess', status = 'expired', exit_reason = 'bindings-replaced' WHERE id = ?`)
      .run(ghost.id)
    const stale = new Date(Date.now() - 60_000).toISOString()
    db.raw().prepare(`UPDATE sessions SET updated_at = ?, last_heartbeat_at = ? WHERE id = 'shared-sess'`).run(stale, stale)

    const touch = await service.touchLivenessAsync('shared-sess')
    assert.equal(touch.sessionTouched, true, 'a session resolving to a live active row must accept the touch despite expired siblings')
    const row = db.raw().prepare(`SELECT updated_at FROM sessions WHERE id = 'shared-sess'`).get() as { updated_at: string }
    assert.ok(Date.parse(row.updated_at) > Date.parse(stale), 'sessions.updated_at must advance')
    assert.ok(live.id, 'live row exists')
  } finally {
    await db.close()
  }
})

test('a session held only by non-reactivatable rows still refuses the touch (phantom fence)', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-poisoned-only'
    service.upsertWorkspace({ id: wsId, title: 'Poisoned Only', paths: ['/tmp/ws-poisoned-only'] })
    const phantom = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'phantom-sess', metadata: { nonTerminal: true }
    })
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired', exit_reason = 'dead-pane' WHERE id = ?`).run(phantom.id)
    const stale = new Date(Date.now() - 60_000).toISOString()
    db.raw().prepare(`UPDATE sessions SET updated_at = ?, last_heartbeat_at = ? WHERE id = 'phantom-sess'`).run(stale, stale)

    const touch = await service.touchLivenessAsync('phantom-sess')
    assert.equal(touch.sessionTouched, false, 'a phantom-only session must keep refusing revival')
    const row = db.raw().prepare(`SELECT updated_at FROM sessions WHERE id = 'phantom-sess'`).get() as { updated_at: string }
    assert.equal(row.updated_at, stale, 'sessions.updated_at must stay frozen')
  } finally {
    await db.close()
  }
})

// ---------------------------------------------------------------------------
// Part 6: acknowledged-beat dead-man logic and leak-class guards (task 247eb25e)
// ---------------------------------------------------------------------------

test('a daemon whose beats succeed but whose durable touch is refused recovers after N unacknowledged ticks', async () => {
  const { scriptsDir, stubLog } = buildDaemonRoot({ heartbeatOk: true, touched: false })
  const daemon = spawnDaemon(scriptsDir, ['--watch-pid', String(process.pid)])
  try {
    const commands = await waitForInvocations(
      stubLog,
      (seen) => seen.includes('channel-register') && seen.filter((cmd) => cmd === 'session-touch').length >= 3
    )
    assert.equal(daemon.exitCode, null, 'the daemon must stay alive while recovering')
    assert.ok(
      commands.includes('channel-register'),
      'three consecutive unacknowledged touches must trigger a channel re-register even though every beat succeeded'
    )
    assert.ok(commands.filter((cmd) => cmd === 'session-touch').length >= 3, 'the touch keeps being attempted throughout')
  } finally {
    daemon.kill('SIGKILL')
  }
})

test('a daemon with no watch-pid refuses to start (leak-class fence, finding 1b544e26)', async () => {
  const { scriptsDir } = buildDaemonRoot({ heartbeatOk: true })
  const daemon = spawnDaemon(scriptsDir, ['--watch-pid', '0'])
  const exited = await Promise.race([
    new Promise((resolve) => daemon.on('exit', () => resolve(true))),
    delay(2_000).then(() => false)
  ])
  if (daemon.exitCode === null) daemon.kill('SIGKILL')
  assert.equal(exited, true, 'a daemon that watches nothing can never reap itself and must not run')
})

test('a hung beat child cannot freeze the daemon loop (finding 37e1b6ef shape)', async () => {
  const { scriptsDir, stubLog } = buildDaemonRoot({ heartbeatOk: true, heartbeatHangs: true })
  const daemon = spawn(process.execPath, [
    join(scriptsDir, 'channel-presence-heartbeat.mjs'),
    '--registration-id', 'hang-reg-1',
    '--session-id', 'sess-hang-test',
    '--agent-id', 'claude-hbtest-2',
    '--agent-family', 'claude',
    '--topic', 'agents/presence',
    '--interval-ms', '150',
    '--watch-pid', String(process.pid)
  ], { stdio: 'ignore', env: {
    ...process.env,
    CODORQ_PRESENCE_SPAWN_TIMEOUT_MS: '300',
    CODORQ_SESSION_PRESENCE_PS: providerPsForFixture({
      scriptsDir, run: 'hung-beat', sessionId: 'sess-hang-test',
      psBin: join(scriptsDir, 'no-such-ownership-ps'),
      probeLog: join(scriptsDir, 'process-probes.jsonl')
    })
  } })
  try {
    const commands = await waitForInvocations(
      stubLog,
      (seen) => seen.filter((cmd) => cmd === 'session-touch').length >= 2
    )
    assert.equal(daemon.exitCode, null, 'the daemon must survive hanging beat children')
    assert.ok(
      commands.filter((cmd) => cmd === 'session-touch').length >= 2,
      'ticks must keep progressing past hung beats (the timeout converts a hang into a failed beat)'
    )
  } finally {
    daemon.kill('SIGKILL')
  }
})
