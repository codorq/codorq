import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, cpSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SESSION_END_HOOK_TIMEOUT_SECONDS,
  SESSION_END_TOTAL_BUDGET_MS,
  SESSION_END_CHILD_CAP_MS,
  childTimeoutMs,
  remainingBudgetMs,
  resolveSessionEndDeadline,
  runBounded
} from '../scripts/lib/session-end-budget.mjs'

// Task 8231cc5b. Claude Code gives a SessionEnd hook 1.5s unless the entry raises it, and cancels
// it otherwise - which the operator saw as `SessionEnd hook ... failed: Hook cancelled`. The end
// path could not fit: capture allowed a 4s child and the cleanup after it spawned unbounded ones.

const repoRoot = join(import.meta.dirname, '..')

test('the internal budget is strictly shorter than the timeout we ask the agent CLI for', () => {
  // If these ever cross, the hook is cancelled before it can log why it was slow, which is the
  // failure mode this task exists to remove.
  assert.ok(
    SESSION_END_TOTAL_BUDGET_MS < SESSION_END_HOOK_TIMEOUT_SECONDS * 1000,
    `internal budget ${SESSION_END_TOTAL_BUDGET_MS}ms must be under the ${SESSION_END_HOOK_TIMEOUT_SECONDS}s hook timeout`
  )
  assert.ok(SESSION_END_CHILD_CAP_MS < SESSION_END_TOTAL_BUDGET_MS, 'no single child may consume the whole budget')
})

test('the deadline is absolute and inherited, so a second process cannot restart the clock', () => {
  const inherited = resolveSessionEndDeadline({ CODORQ_SESSION_END_DEADLINE_EPOCH_MS: '1700000005000' }, 1700000000000)
  assert.equal(inherited, 1700000005000)

  const fresh = resolveSessionEndDeadline({}, 1700000000000)
  assert.equal(fresh, 1700000000000 + SESSION_END_TOTAL_BUDGET_MS)

  // The second process sees less budget than the first, which is the point.
  assert.equal(remainingBudgetMs(inherited, 1700000003000), 2000)
})

test('a child gets what is left, capped, and nothing once the budget is spent', () => {
  const deadline = 1700000008000
  assert.equal(childTimeoutMs(deadline, 1700000000000), SESSION_END_CHILD_CAP_MS, 'capped while plenty remains')
  assert.equal(childTimeoutMs(deadline, 1700000006000), 2000, 'whatever is left when it is under the cap')
  assert.equal(childTimeoutMs(deadline, 1700000007990), 0, 'nothing worth starting near the deadline')
  assert.equal(childTimeoutMs(deadline, 1700000009000), 0, 'nothing at all once past it')
})

test('a hung child is killed at the deadline rather than holding the terminal', () => {
  const started = Date.now()
  const deadline = started + 600
  const result = runBounded(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {}, deadline)
  const elapsed = Date.now() - started

  assert.equal(result.timedOut, true, 'the hang must be reported, not swallowed as success')
  assert.ok(elapsed < 3000, `must not outlive its slice; took ${elapsed}ms`)
})

test('a child is skipped, not started, once there is no budget left', () => {
  const started = Date.now()
  const result = runBounded(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {}, started - 1)
  assert.equal(result.skipped, true, 'a skipped step is reported so it can be logged as deferred')
  assert.equal(result.timedOut, false)
  assert.ok(Date.now() - started < 500, 'skipping is immediate')
})

test('a healthy child still runs and its output is returned', () => {
  const result = runBounded(process.execPath, ['-e', 'process.stdout.write("done")'], {}, Date.now() + 5000)
  assert.equal(result.skipped, false)
  assert.equal(result.timedOut, false)
  assert.equal(result.status, 0)
  assert.equal(result.stdout, 'done')
})

// End-to-end over the real hook scripts. These are the cases the operator hit.

// Every scratch home sits under an explicit ESM package scope, as it does when TMPDIR lies inside
// this repository (package.json "type": "module"). The staged fake CLI must declare its own module
// type to load there; without that, QA's in-repo TMPDIR parsed it as ESM and require() threw before
// the hook could run it.
function scratchHome() {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-session-end-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
  mkdirSync(join(dir, 'channel-state'), { recursive: true })
  return dir
}

// The hook resolves its pane from TMUX_PANE/TMUX and, with a tmux server, from process ancestry
// (scripts/lib/current-tmux-pane.mjs), and falls back to WEZTERM_PANE. Launched from an agent pane it
// would see, and in closing mode act on, that live pane. The child therefore gets no inherited pane
// hints and a private, empty tmux socket directory (short path: socket paths are length-limited), as
// on CI. Isolation is applied after the caller's overrides so no test can reintroduce a live pane.
export function isolatedEndHookEnv(base: NodeJS.ProcessEnv, env: Record<string, string>, tmuxDir: string): NodeJS.ProcessEnv {
  return { ...base, ...env, TMUX: '', TMUX_PANE: '', WEZTERM_PANE: '', TMUX_TMPDIR: tmuxDir }
}

function runEndHook(env: Record<string, string>, payload: string, root: string = repoRoot) {
  const tmuxDir = mkdtempSync('/tmp/cq-tmux-')
  try {
    const started = Date.now()
    const result = spawnSync('bash', [join(root, 'scripts', 'hooks', 'claude-session-end.sh')], {
      cwd: root,
      input: payload,
      encoding: 'utf-8',
      env: isolatedEndHookEnv(process.env, env, tmuxDir),
      timeout: 30000
    })
    return { result, elapsed: Date.now() - started }
  } finally {
    rmSync(tmuxDir, { recursive: true, force: true })
  }
}

/**
 * A staged root whose `dist/index.js` answers as a reachable runtime: `workspace-resolve` returns a
 * workspace, everything else exits 0.
 *
 * session-channel-presence.mjs exits immediately when dist/index.js is absent, so this test used to
 * measure whether the checkout it ran from had been built. The operator's main checkout has a built
 * dist/ and every fresh agent worktree does not, so the hook returned having done nothing -- no
 * capture, no unregister, no presence-state removal -- and the assertion failed for a reason with
 * nothing to do with the hook. Staging a dist keeps the assertions about the hook. Deleting the
 * staged dist reproduces the original failure, which is what makes them still worth asserting.
 */
function stagedReachableRoot(home: string, workspaceId: string): string {
  const stagedRoot = join(home, 'staged')
  mkdirSync(join(stagedRoot, 'dist'), { recursive: true })
  // The fake CLI below is CommonJS; declare it so it loads under any enclosing package scope.
  writeFileSync(join(stagedRoot, 'dist', 'package.json'), JSON.stringify({ type: 'commonjs' }))
  cpSync(join(repoRoot, 'scripts'), join(stagedRoot, 'scripts'), { recursive: true })
  writeFileSync(join(stagedRoot, 'dist', 'index.js'), `const { appendFileSync } = require('node:fs')
const argv = process.argv.slice(2)
if (process.env.CODORQ_TEST_INVOCATION_LOG) {
  appendFileSync(process.env.CODORQ_TEST_INVOCATION_LOG, JSON.stringify(argv) + '\\n')
}
if (argv[0] === 'workspace-resolve') {
  process.stdout.write(JSON.stringify({ ok: true, workspace: { id: ${JSON.stringify(workspaceId)} } }) + '\\n')
} else {
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n')
}
process.exit(0)
`)
  return stagedRoot
}

test('an unresolved workspace exits 0 quickly instead of showing a hook failure', () => {
  const home = scratchHome()
  try {
    const { result, elapsed } = runEndHook({
      CODORQ_CHANNEL_STATE_DIR: join(home, 'channel-state'),
      CODORQ_DIR: join(home, 'codorq'),
      CODORQ_DB_ENGINE: 'sqlite',
      CODORQ_SESSION_ID: 'no-such-session'
    }, JSON.stringify({ session_id: 'no-such-session', cwd: '/nonexistent/path/for/this/test' }))

    assert.equal(result.status, 0, `hook must exit 0; stderr: ${result.stderr}`)
    assert.ok(elapsed < SESSION_END_TOTAL_BUDGET_MS, `must finish inside the internal budget; took ${elapsed}ms`)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an already-spent deadline still exits 0 and does not hang', () => {
  const home = scratchHome()
  try {
    const { result, elapsed } = runEndHook({
      CODORQ_CHANNEL_STATE_DIR: join(home, 'channel-state'),
      CODORQ_DIR: join(home, 'codorq'),
      CODORQ_DB_ENGINE: 'sqlite',
      CODORQ_SESSION_ID: 'expired-budget',
      // The shell honours an inherited deadline, so this is what the second process sees when the
      // first one was slow.
      CODORQ_SESSION_END_DEADLINE_EPOCH_MS: String(Date.now() - 1000)
    }, JSON.stringify({ session_id: 'expired-budget' }))

    assert.equal(result.status, 0, `hook must exit 0 even with no budget; stderr: ${result.stderr}`)
    assert.ok(elapsed < SESSION_END_TOTAL_BUDGET_MS, `must not wait; took ${elapsed}ms`)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a hung runtime is bounded, logged as deferred, and never delays exit', () => {
  const home = scratchHome()
  const logDir = join(home, 'capture-logs')
  try {
    // The scripts resolve their dist entry relative to their own location, so a staged root with a
    // hanging dist is how "Codorq slow or unreachable" is reproduced honestly. Before this change
    // these unregister calls were unbounded and would wait on it indefinitely, which is what took
    // the hook past its budget and produced `Hook cancelled`.
    const stagedRoot = join(home, 'staged')
    mkdirSync(join(stagedRoot, 'dist'), { recursive: true })
    cpSync(join(repoRoot, 'scripts'), join(stagedRoot, 'scripts'), { recursive: true })
    writeFileSync(join(stagedRoot, 'dist', 'index.js'), 'setTimeout(() => {}, 600000)\n')

    const stateDir = join(home, 'channel-state')
    writeFileSync(join(stateDir, 'claude-hung-session.json'), JSON.stringify({
      registrationId: 'reg-hung',
      agentId: 'claude-ws-hung-1',
      sessionId: 'hung-session',
      workspaceId: 'ws-hung',
      agent: 'claude'
    }))

    const started = Date.now()
    const result = spawnSync(process.execPath, [join(stagedRoot, 'scripts', 'session-channel-presence.mjs'), '--agent', 'claude', '--mode', 'end'], {
      cwd: stagedRoot,
      input: JSON.stringify({ session_id: 'hung-session' }),
      encoding: 'utf-8',
      env: {
        ...process.env,
        CODORQ_CHANNEL_STATE_DIR: stateDir,
        CODORQ_CAPTURE_LOG_DIR: logDir,
        CODORQ_DIR: join(home, 'codorq'),
        CODORQ_DB_ENGINE: 'sqlite',
        CODORQ_SESSION_END_DEADLINE_EPOCH_MS: String(Date.now() + 2500)
      },
      timeout: 30000
    })
    const elapsed = Date.now() - started

    assert.equal(result.status, 0, `cleanup must exit 0; stderr: ${result.stderr}`)
    assert.ok(elapsed < SESSION_END_TOTAL_BUDGET_MS, `a hung runtime must not hold the hook; took ${elapsed}ms`)

    const day = new Date().toISOString().slice(0, 10)
    const logPath = join(logDir, `${day}.jsonl`)
    assert.ok(existsSync(logPath), 'the hook must leave a record of what it could not finish')
    const entries = readFileSync(logPath, 'utf-8').trim().split('\n').map((line) => JSON.parse(line))
    const deferred = entries.find((entry) => entry.reason === 'cleanup_deferred_to_ttl')
    assert.ok(deferred, 'deferred cleanup must be logged, not silently skipped')

    const steps = JSON.parse(deferred.error)
    assert.deepEqual(
      steps.map((step: any) => step.step).sort(),
      ['agent-unregister', 'channel-unregister'],
      'both unregisters against a hung runtime are recorded as deferred to TTL'
    )
    // Either shape is a deferral: killed in its slice, or skipped because none was left.
    assert.ok(steps.every((step: any) => step.reason === 'timed_out' || step.reason === 'budget_exhausted'))

    // Retain failed-cleanup evidence; the presence decision refuses to short-circuit on it.
    const retained = JSON.parse(readFileSync(join(stateDir, 'claude-hung-session.json'), 'utf-8'))
    assert.equal(retained.sessionEndClosing.cleanupDeferred.length, 2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the installer timeout and the runtime budget cannot drift apart', async () => {
  const wiring = await import('../src/hooks/wiring.js')
  // The value is duplicated across a language boundary on purpose; this is what keeps the copies
  // honest, since a mismatch would let the hook be cancelled before its own deadline fires.
  assert.equal(wiring.SESSION_END_HOOK_TIMEOUT_SECONDS, SESSION_END_HOOK_TIMEOUT_SECONDS)
})

test('the shell wrapper uses the same total budget as the node helpers', () => {
  const wrapper = readFileSync(join(repoRoot, 'scripts', 'hooks', 'claude-session-end.sh'), 'utf-8')
  const match = wrapper.match(/date \+%s\)\s*\*\s*1000\s*\+\s*(\d+)/)
  assert.ok(match, 'the wrapper must seed one absolute deadline')
  assert.equal(Number(match[1]), SESSION_END_TOTAL_BUDGET_MS)
})

test('the installed hook entry carries the timeout, and a pre-existing entry is repaired', async () => {
  const { ensureJsonEventCommand } = await import('../src/hooks/wiring.js')

  // Fresh install.
  const config: any = {}
  assert.equal(ensureJsonEventCommand(config, 'SessionEnd', '/hooks/claude-session-end.sh', SESSION_END_HOOK_TIMEOUT_SECONDS), true)
  assert.equal(config.hooks.SessionEnd[0].hooks[0].timeout, SESSION_END_HOOK_TIMEOUT_SECONDS)

  // Idempotent once correct.
  assert.equal(ensureJsonEventCommand(config, 'SessionEnd', '/hooks/claude-session-end.sh', SESSION_END_HOOK_TIMEOUT_SECONDS), false)

  // The case that actually matters: the hook was wired long before the budget existed, so a repair
  // run has to fix the entry that is already there rather than only new ones.
  const legacy: any = {
    hooks: { SessionEnd: [{ matcher: '', hooks: [{ type: 'command', command: '/hooks/claude-session-end.sh' }] }] }
  }
  assert.equal(ensureJsonEventCommand(legacy, 'SessionEnd', '/hooks/claude-session-end.sh', SESSION_END_HOOK_TIMEOUT_SECONDS), true)
  assert.equal(legacy.hooks.SessionEnd[0].hooks[0].timeout, SESSION_END_HOOK_TIMEOUT_SECONDS)

  // A deliberate, larger operator timeout is preserved; repair only raises missing or too-small
  // values and never silently overwrites a hand-tuned setting.
  const deliberate: any = {
    hooks: { SessionEnd: [{ matcher: '', hooks: [{ type: 'command', command: '/hooks/claude-session-end.sh', timeout: 30 }] }] }
  }
  assert.equal(ensureJsonEventCommand(deliberate, 'SessionEnd', '/hooks/claude-session-end.sh', SESSION_END_HOOK_TIMEOUT_SECONDS), false)
  assert.equal(deliberate.hooks.SessionEnd[0].hooks[0].timeout, 30)

  // Hooks without a declared budget are untouched, so this cannot quietly retime every hook.
  const other: any = {}
  ensureJsonEventCommand(other, 'Stop', '/hooks/claude-post-response.sh')
  assert.equal('timeout' in other.hooks.Stop[0].hooks[0], false)
})

test('a Claude clear SessionEnd preserves the live identity for the following SessionStart', () => {
  const home = scratchHome()
  const invocationLog = join(home, 'runtime-invocations.jsonl')
  const stateDir = join(home, 'channel-state')
  const sessionId = 'clear-session-before'
  const statePath = join(stateDir, `claude-${sessionId}.json`)
  try {
    writeFileSync(statePath, JSON.stringify({
      registrationId: 'reg-clear',
      agentId: 'claude-ws-clear-1',
      sessionId,
      workspaceId: 'ws-clear',
      agent: 'claude'
    }))
    const stagedRoot = stagedReachableRoot(home, 'ws-clear')

    const { result } = runEndHook({
      CODORQ_CHANNEL_STATE_DIR: stateDir,
      CODORQ_CAPTURE_LOG_DIR: join(home, 'capture-logs'),
      CODORQ_DIR: join(home, 'codorq'),
      CODORQ_DB_ENGINE: 'sqlite',
      CODORQ_SESSION_ID: sessionId,
      CODORQ_TEST_INVOCATION_LOG: invocationLog
    }, JSON.stringify({ session_id: sessionId, reason: 'clear', cwd: stagedRoot }), stagedRoot)

    assert.equal(result.status, 0, `clear must finish cleanly; stderr: ${result.stderr}`)
    assert.equal(existsSync(statePath), true, 'clear preserves the state needed to reconnect the same pane owner')
    assert.equal(existsSync(invocationLog), false, 'clear does not unregister or capture a process that is still alive')
    assert.equal(existsSync(join(home, 'capture-logs', `${new Date().toISOString().slice(0, 10)}.jsonl`)), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a healthy session still captures and unregisters, exactly once', () => {
  const home = scratchHome()
  const logDir = join(home, 'capture-logs')
  const invocationLog = join(home, 'runtime-invocations.jsonl')
  try {
    const stateDir = join(home, 'channel-state')
    writeFileSync(join(stateDir, 'claude-healthy-session.json'), JSON.stringify({
      registrationId: 'reg-healthy',
      agentId: 'claude-ws-healthy-1',
      sessionId: 'healthy-session',
      workspaceId: 'ws-healthy',
      agent: 'claude'
    }))

    const stagedRoot = stagedReachableRoot(home, 'ws-healthy')

    const started = Date.now()
    const { result } = runEndHook({
      CODORQ_CHANNEL_STATE_DIR: stateDir,
      CODORQ_CAPTURE_LOG_DIR: logDir,
      CODORQ_DIR: join(home, 'codorq'),
      CODORQ_DB_ENGINE: 'sqlite',
      CODORQ_SESSION_ID: 'healthy-session',
      CODORQ_TEST_INVOCATION_LOG: invocationLog
    }, JSON.stringify({ session_id: 'healthy-session', cwd: stagedRoot }), stagedRoot)
    const elapsed = Date.now() - started

    assert.equal(result.status, 0, `healthy exit must be clean; stderr: ${result.stderr}`)
    assert.ok(elapsed < SESSION_END_TOTAL_BUDGET_MS, `healthy path must fit the budget; took ${elapsed}ms`)

    const day = new Date().toISOString().slice(0, 10)
    const logPath = join(logDir, `${day}.jsonl`)
    assert.ok(existsSync(logPath), 'the healthy path still logs what it did')
    const entries = readFileSync(logPath, 'utf-8').trim().split('\n').map((line) => JSON.parse(line))

    // The wrapper sets CODORQ_SKIP_SESSION_END_CAPTURE for the second process precisely so the two
    // do not both capture; a regression there would double-write the checkpoint.
    const captures = entries.filter((entry) => entry.trigger === 'session_end' && entry.reason !== 'cleanup_deferred_to_ttl')
    assert.equal(captures.length, 1, `capture must run exactly once; saw ${captures.length} capture entries: ${JSON.stringify(captures.map((entry) => ({ ok: entry.ok, reason: entry.reason })))}`)

    const invocations = readFileSync(invocationLog, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[])
    const commands = invocations.map((argv) => argv[0])
    assert.equal(commands.filter((command) => command === 'agent-unregister').length, 1, 'agent identity is retired exactly once')
    assert.equal(commands.filter((command) => command === 'lifecycle-capture').length, 1, 'lifecycle capture runs exactly once')
    assert.ok(
      commands.indexOf('agent-unregister') < commands.indexOf('lifecycle-capture'),
      'agent is non-dispatchable before the potentially lengthy capture begins'
    )
    assert.equal(commands.filter((command) => command === 'channel-unregister').length, 1, 'channel cleanup still runs once')

    // Presence state is cleared, so the next session does not think it is still registered.
    assert.equal(existsSync(join(stateDir, 'claude-healthy-session.json')), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the end-hook child sees no inherited pane hints and resolves no current pane', async () => {
  const { resolveCurrentTmuxPaneEvidence } = await import('../scripts/lib/current-tmux-pane.mjs')
  const inherited = { ...process.env, TMUX: '/tmp/tmux-501/default,1234,0', TMUX_PANE: '%901777', WEZTERM_PANE: '42' }
  const env = isolatedEndHookEnv(inherited, { TMUX_PANE: '%901888' }, '/tmp/cq-tmux-fixture')
  assert.equal(env.TMUX, '')
  assert.equal(env.TMUX_PANE, '', 'a caller override cannot reintroduce a pane')
  assert.equal(env.WEZTERM_PANE, '')
  assert.equal(env.TMUX_TMPDIR, '/tmp/cq-tmux-fixture')
  // An empty private server lists no panes; with no env hint the resolver has nothing to bind to.
  const noServer = () => ({ status: 1, stdout: '', stderr: 'no server running', error: undefined })
  for (const allowMissingTmuxEnv of [false, true]) {
    assert.equal(resolveCurrentTmuxPaneEvidence({ env, spawnSync: noServer, allowMissingTmuxEnv }).paneId, '')
  }
  // Control: the inherited hints alone would have named a pane despite the empty server.
  assert.equal(resolveCurrentTmuxPaneEvidence({ env: inherited, spawnSync: noServer }).paneId, '%901777')
})
