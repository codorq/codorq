#!/usr/bin/env node
// Live wake canary (task 71dff89c): before a runtime activation, prove that a candidate build
// delivers an ordinary routine wake to a real idle pane of every agent family. The canary runs the
// candidate's dist against its own data directory, its own disposable PostgreSQL container, its own
// ports and its own tmux server, so it never touches the serving runtime, its database or panes.
//
//   node scripts/wake-canary.mjs --candidate <checkout> --commit <full SHA> --out <new evidence dir>
//        [--families claude,codex,antigravity] [--canary-home <dir>] [--timeout-ms 300000] [--run]
//
// Without --run it prints the plan and exits. With --run it starts real CLIs, which spends model
// quota, so every live run needs operator approval. Exit code is non-zero when any family fails.

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canaryIsolationViolations } from './lib/wake-canary-isolation.mjs'
import { assertOwnedDirectoryTree, hashCanaryFiles, reserveCanaryPaths, settleCanaryCleanup, spawnCanaryRuntime, validateCanaryPaths } from './lib/wake-canary-custody.mjs'
import { drainProcessGroup, listProcessGroupMembers, readProcessTable } from './lib/process-tree-teardown.mjs'

export const CANARY_FAMILIES = ['claude', 'codex', 'antigravity']
const FAMILY_COMMANDS = { claude: 'claude', codex: 'codex', antigravity: 'agy' }
const RUNNER_FILES = ['wake-canary.mjs', 'lib/wake-canary-custody.mjs', 'lib/wake-canary-isolation.mjs', 'lib/process-tree-teardown.mjs']
const processDeps = { spawnSync }
const presentId = value => typeof value === 'string' && value.length > 0
// Session-only Antigravity settings (never saved): allow the Codorq MCP tools, nothing else.
export const ANTIGRAVITY_SESSION_SETTINGS = JSON.stringify({ permissions: { allow: ['mcp(codorq/*)'] } })
// Session-only Codex overrides (-c, never saved). The sandbox matches how the operator runs Codex
// (workspace-write with network access, on-request approvals); without network access the sandbox
// also blocks the tmux socket, so the Codorq bootstrap reports tmux_unavailable. The Codorq MCP tools
// run without an approval prompt, and the low-quota "switch model" nudge is skipped.
export const CODEX_SESSION_OVERRIDES = [
  'sandbox_mode="workspace-write"',
  'sandbox_workspace_write.network_access=true',
  'approval_policy="on-request"',
  'mcp_servers.codorq.default_tools_approval_mode="approve"',
  'notice.hide_rate_limit_model_nudge=true'
]

export function parseCanaryArgs(argv) {
  const value = (flag) => {
    const index = argv.indexOf(flag)
    return index === -1 ? undefined : argv[index + 1]
  }
  const families = (value('--families') ?? CANARY_FAMILIES.join(',')).split(',').map((family) => family.trim()).filter(Boolean)
  const unknown = families.filter((family) => !CANARY_FAMILIES.includes(family))
  if (new Set(families).size !== families.length || !families.length) throw new Error('families must be distinct and nonempty')
  if (unknown.length) throw new Error(`unknown families: ${unknown.join(', ')}`)
  if (!value('--candidate')) throw new Error('--candidate <checkout> is required')
  if (!value('--out')) throw new Error('--out <evidence dir> is required')
  const timeoutMs = Number(value('--timeout-ms') ?? 300_000)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('invalid --timeout-ms')
  const commit = value('--commit')
  if (argv.includes('--run') && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit ?? '')) throw new Error('--run requires --commit with a full Git object id')
  return {
    commit,
    candidate: resolve(value('--candidate')),
    out: resolve(value('--out')),
    families,
    canaryHome: value('--canary-home') ? resolve(value('--canary-home')) : join(homedir(), '.codorq-wake-canary-home'),
    timeoutMs,
    pgImage: value('--pg-image') ?? 'postgres:16',
    run: argv.includes('--run')
  }
}

/** Everything the run will start, with no side effects, so it can be printed, guarded and tested. */
export function buildCanaryPlan({ runId, root, candidate, families, canaryHome, mcpPort, webPort, pgPort, pgPassword }) {
  const codorqDir = join(root, 'codorq')
  const pgDatabase = `codorq_canary_${runId}`
  const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`
  const workspaceId = `canary-${runId}`
  // A persistent folder the operator trusted once in Claude, like the logins in the canary HOME.
  // A fresh per-run folder would stop Claude on its workspace trust prompt.
  const workspaceDir = join(canaryHome, 'workspace')
  const env = {
    HOME: canaryHome,
    CODORQ_DIR: codorqDir,
    CODORQ_DB_ENGINE: 'postgres',
    CODORQ_WAKE_CANARY_RUN_ID: runId,
    CODORQ_PG_URL: `postgres://canary:${pgPassword}@127.0.0.1:${pgPort}/${pgDatabase}`,
    CODORQ_PG_SSL: 'false',
    CODORQ_NOTIFY_BACKENDS: 'off',
    CODORQ_WORKSPACE_ID: workspaceId,
    CODORQ_AGENT_ROLES: 'dev',
    TMUX_TMPDIR: join(root, 'tmux')
  }
  const cli = (...args) => [process.execPath, join(candidate, 'dist', 'index.js'), ...args]
  return {
    runId,
    canaryRoot: root,
    codorqDir,
    tmuxTmpdir: env.TMUX_TMPDIR,
    socketPath: join(codorqDir, 'channel.sock'),
    workspaceId,
    workspaceDir,
    mcpPort,
    webPort,
    mcpUrl,
    pgDatabase,
    pgContainer: { name: `codorq-canary-${runId}`, label: `codorq.canary=${runId}`, port: pgPort },
    env,
    commands: {
      migrate: cli('db-migrate'),
      up: cli('up', '--mcp-port', String(mcpPort), '--web-port', String(webPort), '--socket', join(codorqDir, 'channel.sock')),
      workspace: cli('workspace-upsert', '--id', workspaceId, '--title', `Wake canary ${runId}`, '--path', workspaceDir, '--primary-path', workspaceDir)
    },
    panes: families.map((family) => ({
      family,
      session: `canary-${family}`,
      // All three families use the dedicated canary HOME. Claude loads only project settings.
      command: family === 'claude'
        ? ['claude', '--setting-sources', 'project', '--strict-mcp-config', '--mcp-config', join(root, 'mcp.json')]
        // agy asks before reading files outside the workspace: its own MCP config in the canary HOME and
        // the runtime's payload-cache files under the run root. Adding both keeps those reads in scope.
        : family === 'antigravity' ? ['agy', '--settings', ANTIGRAVITY_SESSION_SETTINGS, '--add-dir', canaryHome, '--add-dir', root]
          : family === 'codex' ? ['codex', ...CODEX_SESSION_OVERRIDES.flatMap((override) => ['-c', override])] : [FAMILY_COMMANDS[family]],
      env: family === 'codex' ? { CODEX_HOME: join(canaryHome, '.codex') } : {},
      setup: family === 'claude' ? null : cli('agent-setup', '--agent', family, '--root', candidate, '--mcp-url', mcpUrl),
      // Claude registers from its SessionStart hook. A fresh Codex or Antigravity pane registers on its
      // first check-in, as when an operator starts one; the wake under test comes afterwards.
      bootstrap: family === 'claude' ? null : 'c'
    }))
  }
}

/**
 * One family's verdict from what the isolated runtime recorded. A wake counts only when the runtime
 * recorded terminal submission and the same bound agent checked in and then claimed its task.
 */
export function familyVerdict(observation) {
  if (observation.setupBlock) return { status: 'FAIL', reason: observation.setupBlock }
  if (!observation.agentId) return { status: 'FAIL', reason: 'agent_not_registered' }
  const { wake, checkIn, transition, binding } = observation
  const fail = reason => ({ status: 'FAIL', reason })
  if (wake?.terminalSubmissionVerified !== true || !['inserted', 'verified'].includes(wake.state) || !presentId(wake.submissionAttemptId) || !presentId(wake.bindingId) ||
    !presentId(wake.sessionId) || wake.taskStatus !== 'ready' || wake.retiredAt ||
    wake.agentId !== observation.agentId || !Number.isFinite(Date.parse(wake.insertedAt))) return fail(observation.refusalReason ?? 'no_verified_routine_wake')
  if (binding?.status !== 'live' || binding.id !== wake.bindingId || binding.agentId !== wake.agentId ||
    binding.sessionId !== wake.sessionId) return fail('wake_recipient_binding_mismatch')
  if (!presentId(observation.taskId) || checkIn?.taskId !== observation.taskId || checkIn?.agentId !== wake.agentId ||
    checkIn?.sessionId !== wake.sessionId || checkIn?.bindingId !== wake.bindingId ||
    checkIn?.submissionAttemptId !== wake.submissionAttemptId) return fail('no_check_in_for_wake_attempt')
  const ordering = [wake.insertedAt, checkIn.at, transition?.at].map(at => Date.parse(at))
  if (!ordering.every(Number.isFinite) || ordering[1] <= ordering[0] || ordering[2] < ordering[1]) return fail('invalid_wake_check_in_claim_order')
  if (transition?.from !== 'ready' || transition.to !== 'in_progress' || transition.actorAgentId !== wake.agentId ||
    observation.assignedAgentId !== wake.agentId) return fail('no_claim_by_wake_recipient')
  return { status: 'PASS', reason: null }
}

// A pane that never registered usually sits on a first-run screen the canary cannot answer for
// the operator. Name it, so the report says what to set up instead of only agent_not_registered.
const SETUP_SCREENS = [
  [/Yes, I trust this folder/, 'claude_workspace_trust_prompt'],
  [/Choose your color scheme/, 'antigravity_first_run_setup'],
  [/always allow tool '[^']*' \(Persist to/, 'antigravity_tool_permission_prompt'],
  [/Allow access to this file\?/, 'antigravity_file_access_prompt'],
  [/Allow the codorq MCP server to run tool/, 'codex_mcp_approval_prompt'],
  [/Switch to [\w.-]+ +Fast and affordable|Keep current model/, 'codex_rate_limit_model_prompt'],
  [/Sign in with|Log in with|Please log in|not logged in/i, 'login_required']
]

export function classifyUnregisteredPane(text) {
  return SETUP_SCREENS.find(([pattern]) => pattern.test(text))?.[1] ?? null
}

/**
 * The environment the canary inherits. Run from inside an agent pane, $TMUX would point tmux at the
 * operator's server instead of the canary's, and inherited CODORQ_* values would carry the caller's
 * identity, workspace and database into the canary.
 */
export function canaryBaseEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'USER', 'LOGNAME', 'TZ'].includes(key)))
}

export function formatCanaryReport(provenance, results, cleanup, runError) {
  const complete = results.length === CANARY_FAMILIES.length &&
    CANARY_FAMILIES.every(family => results.filter(result => result.family === family).length === 1)
  const bound = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(provenance?.commit ?? '') &&
    ['artifactSha256', 'runnerSha256'].every(key => /^[a-f0-9]{64}$/.test(provenance[key] ?? ''))
  const ok = complete && bound && cleanup?.ok === true && !runError && results.every(({ verdict }) => verdict.status === 'PASS')
  const lines = [`Wake canary activation: ${ok ? 'PASS' : 'FAIL'} (${provenance?.commit ?? 'candidate unverified'})`]
  if (provenance) lines.push(`  dist SHA-256: ${provenance.artifactSha256}; runner SHA-256: ${provenance.runnerSha256}`)
  if (!complete) lines.push('  Missing or duplicate family evidence cannot authorize activation.')
  if (cleanup?.ok !== true) lines.push('  Cleanup was not verified.')
  if (runError) lines.push(`  Run error: ${runError}`)
  for (const { family, verdict } of results) lines.push(`  ${family.padEnd(12)} ${verdict.status}${verdict.reason ? ` (${verdict.reason})` : ''}`)
  return { ok, text: lines.join('\n') }
}

// Every child gets a deadline: a CLI that reports an error and then never exits must fail the step,
// not hang the run (attempt 3 waited 16 minutes on task-create).
function sh(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024, killSignal: 'SIGKILL', ...options })
  const timedOut = result.error?.code === 'ETIMEDOUT' ? `timed out: ${command} ${args.join(' ').slice(0, 120)}\n` : ''
  return { status: result.status, stdout: result.stdout ?? '', stderr: `${timedOut}${result.stderr ?? ''}` }
}

function listeningPorts() {
  const probe = sh('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fn'])
  if (probe.status !== 0 && !(probe.status === 1 && !probe.stderr && !probe.stdout)) throw new Error('port inventory unavailable')
  return [...probe.stdout.matchAll(/:(\d+)$/gm)].map((match) => Number(match[1]))
}

function freePort(taken) {
  for (;;) {
    const port = 20000 + Math.floor(Math.random() * 20000)
    if (!taken.has(port)) {
      taken.add(port)
      return port
    }
  }
}

async function sleep(ms) {
  await new Promise((done) => setTimeout(done, ms))
}

function verifyCheckout(candidate, expected, env) {
  const git = args => expectOk(sh('git', args, { env: { ...env, GIT_OPTIONAL_LOCKS: '0' }, cwd: candidate }), 'candidate Git provenance').stdout.trim()
  if (git(['rev-parse', '--show-toplevel']) !== candidate || git(['rev-parse', 'HEAD']) !== expected ||
    git(['status', '--porcelain=v1', '--untracked-files=all'])) throw new Error('candidate checkout does not match clean --commit')
}

function builtIdentity(candidate, commit) {
  if (!lstatSync(join(candidate, 'dist', 'index.js'), { throwIfNoEntry: false })?.isFile()) throw new Error('candidate build did not produce dist/index.js')
  const runner = dirname(fileURLToPath(import.meta.url))
  return { commit, artifactSha256: hashCanaryFiles(candidate, ['dist']), runnerSha256: hashCanaryFiles(runner, RUNNER_FILES) }
}

export function buildIsolatedCanaryCandidate({ candidate, commit, root, out }, env) {
  verifyCheckout(candidate, commit, env)
  const checkout = join(root, 'candidate')
  mkdirSync(checkout, { mode: 0o700 })
  const archive = join(root, 'candidate.tar')
  expectOk(sh('git', ['archive', '--format=tar', '--output', archive, commit], {
    cwd: candidate, env
  }), 'candidate source archive')
  expectOk(sh('tar', ['-xf', archive, '-C', checkout], { env }), 'private candidate extraction')
  unlinkSync(archive)
  if (lstatSync(join(checkout, 'dist'), { throwIfNoEntry: false })) {
    throw new Error('candidate source archive must not contain dist')
  }
  // Reuse installed dependencies. All sources and build outputs are private to this run.
  symlinkSync(realpathSync(join(candidate, 'node_modules')), join(checkout, 'node_modules'), 'dir')
  const build = sh(process.execPath, ['node_modules/tsup/dist/cli-default.js', 'src/index.ts', '--format', 'esm',
    '--dts', '--clean', '--external', 'express'], { env, cwd: checkout, timeout: 600_000 })
  writeFileSync(join(out, 'build.log'), build.stdout + build.stderr, { flag: 'wx' })
  expectOk(build, 'fresh private candidate build')
  verifyCheckout(candidate, commit, env)
  return builtIdentity(checkout, commit)
}

async function runCanary(options) {
  const paths = validateCanaryPaths({ ...options, operatorHome: homedir(),
    operatorData: process.env.CODORQ_DIR || join(homedir(), '.codorq'), runner: dirname(fileURLToPath(import.meta.url)) })
  options = { ...options, ...paths }
  assertOwnedDirectoryTree(options.canaryHome)
  const lockPath = reserveCanaryPaths(options.out, options.canaryHome)
  const lock = { path: lockPath, identity: lstatSync(lockPath) }
  const runId = randomBytes(4).toString('hex')
  // A short root: macOS limits unix socket paths to about 104 bytes, and tmux and the channel
  // server put their sockets under it. The per-user $TMPDIR under /var/folders is too long.
  let root
  let plan
  let env
  let provenance
  let runError
  const results = []
  const started = { containerId: null, containerAttempted: false, runtime: null, tmux: null, paneGroups: new Map() }
  let cleanupReport
  try {
    root = mkdtempSync(`/tmp/cwc-${runId}-`)
    started.root = lstatSync(root)
    const checkout = join(root, 'candidate')
    const taken = new Set(listeningPorts())
    plan = buildCanaryPlan({
      runId,
      root,
      candidate: checkout,
      families: options.families,
      canaryHome: options.canaryHome,
      mcpPort: freePort(taken),
      webPort: freePort(taken),
      pgPort: freePort(taken),
      pgPassword: randomBytes(12).toString('hex')
    })
    const violations = canaryIsolationViolations(plan, {
      operatorCodorqDir: process.env.CODORQ_DIR || join(homedir(), '.codorq'),
      servingDirs: [options.candidate, options.runner, options.out, options.canaryHome],
      operatorPgDatabases: [process.env.CODORQ_PG_DATABASE || 'codorq'],
      listeningPorts: listeningPorts()
    })
    if (violations.length) throw new Error(`refused: ${violations.join('; ')}`)
    const scratchHome = join(root, 'home')
    for (const dir of [plan.codorqDir, plan.tmuxTmpdir, scratchHome, join(root, 'tmp')]) mkdirSync(dir, { mode: 0o700 })
    const base = { ...canaryBaseEnv(process.env), HOME: scratchHome, TMPDIR: join(root, 'tmp') }
    env = { ...base, ...plan.env, SHELL: '/bin/sh' }
    provenance = buildIsolatedCanaryCandidate({ ...options, root }, base)
    writeFileSync(join(options.out, 'mcp-plan.json'), JSON.stringify({ runId, provenance, families: options.families }, null, 2), { flag: 'wx' })
    writeFileSync(join(root, 'mcp.json'), JSON.stringify({ mcpServers: { codorq: { type: 'http', url: plan.mcpUrl } } }, null, 2))
    started.settings = writeClaudeProjectSettings(plan, checkout)

    started.containerAttempted = true
    const dockerEnv = { ...env, HOME: scratchHome }
    started.dockerEnv = dockerEnv
    const container = sh('docker', ['run', '-d', '--name', plan.pgContainer.name, '--label', plan.pgContainer.label,
      '-e', `POSTGRES_DB=${plan.pgDatabase}`, '-e', 'POSTGRES_USER=canary', '-e', `POSTGRES_PASSWORD=${new URL(plan.env.CODORQ_PG_URL).password}`,
      '-p', `127.0.0.1:${plan.pgContainer.port}:5432`, options.pgImage], { env: dockerEnv })
    if (container.status !== 0) throw new Error(`canary PostgreSQL startup failed (exit ${container.status})`)
    started.containerId = container.stdout.trim()
    await waitFor(() => sh('docker', ['exec', started.containerId, 'pg_isready', '-U', 'canary', '-d', plan.pgDatabase], { env: dockerEnv }).status === 0, 60_000, 'postgres ready')

    plan.dockerEnv = dockerEnv
    expectOk(sh(plan.commands.migrate[0], plan.commands.migrate.slice(1), { env, cwd: checkout }), 'db-migrate')
    const runtime = spawnCanaryRuntime(plan.commands.up, { env: { ...env, HOME: scratchHome }, cwd: root, logPath: join(options.out, 'runtime.log') })
    started.runtime = trackRuntime(runtime)
    await sleep(50)
    rememberRuntime(started.runtime)
    await waitFor(async () => ownedListener(runtime.pid, plan.mcpPort) && ownedListener(runtime.pid, plan.webPort) && (await fetch(`http://127.0.0.1:${plan.mcpPort}/health`).catch(() => null))?.ok === true, 60_000, 'runtime health')
    expectOk(sh(plan.commands.workspace[0], plan.commands.workspace.slice(1), { env, cwd: checkout }), 'workspace-upsert')

    // Start the exact private server with an explicit empty config and retain its process identity
    // before creating any provider pane.
    started.tmux = { attempted: true, identity: null }
    const tmuxConfig = join(root, 'tmux.conf')
    writeFileSync(tmuxConfig, 'set -g default-shell /bin/sh\nset -g remain-on-exit on\n', { flag: 'wx' })
    expectOk(sh('tmux', ['-f', tmuxConfig, 'new-session', '-d', '-s', 'canary-supervisor', '/bin/sleep', '86400'], { env }), 'isolated tmux')
    started.tmux.identity = readOwnedTmuxServer(root, env)
    if (!started.tmux.identity) throw new Error('private tmux server identity missing')
    rememberPaneGroups(started, env)
    for (const pane of plan.panes) {
      if (pane.setup) expectOk(sh(pane.setup[0], pane.setup.slice(1), { env: { ...env, ...pane.env }, cwd: checkout }), `${pane.family} agent-setup`)
      const envArgs = Object.entries({ ...plan.env, ...pane.env }).flatMap(([key, val]) => ['-e', `${key}=${val}`])
      expectOk(sh('tmux', ['new-session', '-d', '-s', pane.session, '-c', plan.workspaceDir, ...envArgs, ...pane.command], { env }), `${pane.family} pane`)
      rememberPaneGroups(started, env)
      // Keep a pane whose CLI exits, so the capture shows why (attempt 3 lost the Codex pane).
      sh('tmux', ['set-option', '-t', pane.session, 'remain-on-exit', 'on'], { env })
    }
    for (const pane of plan.panes.filter((entry) => entry.bootstrap)) {
      if (await paneSettled(pane.session, env, 90_000)) sendCheckIn(pane.session, pane.bootstrap, env)
    }

    rememberPaneGroups(started, env)
    rememberRuntime(started.runtime)
    const agents = await waitForAgents(plan, started.containerId, options.families, 180_000)
    const taskIds = {}
    const seedBlocked = {}
    for (const family of options.families) {
      if (!agents[family]) continue
      const pane = plan.panes.find((entry) => entry.family === family)
      // Seed only after the registration turn is over, so the routine wake, not that turn, takes the task.
      if (pane.bootstrap && !(await paneSettled(pane.session, env, 180_000))) {
        const text = sh('tmux', ['capture-pane', '-p', '-t', pane.session], { env }).stdout
        seedBlocked[family] = classifyUnregisteredPane(text) ?? 'pane_not_idle_after_registration'
        continue
      }
      taskIds[family] = seedTask(plan, env, checkout, family, agents[family])
    }
    // Every family is watched in the same window; a family that never passes must not use up the
    // window of the others (run B attempt 2 read Codex and Antigravity only after the deadline).
    const deadline = Date.now() + options.timeoutMs
    const observations = Object.fromEntries(options.families.map((family) => [family, { agentId: agents[family] }]))
    const pending = () => options.families.filter((family) => taskIds[family] && familyVerdict(observations[family]).status !== 'PASS')
    while (pending().length && Date.now() < deadline) {
      for (const family of pending()) {
        observations[family] = { agentId: agents[family], ...readTask(plan, started.containerId, taskIds[family]) }
      }
      if (pending().length) await sleep(5_000)
    }
    // Raw evidence of every wake outcome and task state, kept before the database is removed.
    writeFileSync(join(options.out, 'scheduler-events.txt'), psql(plan, started.containerId,
      `SELECT timestamp, metadata_json FROM messages WHERE session_id = 'workspace/${plan.workspaceId}/scheduler' ORDER BY id`) + '\n')
    writeFileSync(join(options.out, 'tasks.txt'), psql(plan, started.containerId,
      `SELECT id, status, title, metadata_json FROM tasks ORDER BY created_at`) + '\n')
    for (const family of options.families) {
      let observation = observations[family]
      const pane = plan.panes.find((entry) => entry.family === family)
      const captured = sh('tmux', ['capture-pane', '-p', '-t', pane.session], { env }).stdout
      writeFileSync(join(options.out, `${family}-pane.txt`), captured)
      writeFileSync(join(options.out, `${family}-pane-history.txt`), sh('tmux', ['capture-pane', '-p', '-S', '-3000', '-t', pane.session], { env }).stdout)
      if (seedBlocked[family]) observation = { ...observation, setupBlock: seedBlocked[family] }
      else if (!observation.agentId) observation = { ...observation, setupBlock: classifyUnregisteredPane(captured) ?? undefined }
      results.push({ family, bootstrap: pane.bootstrap, observation, verdict: familyVerdict(observation) })
    }
    verifyCheckout(options.candidate, options.commit, base)
    const finalIdentity = builtIdentity(checkout, options.commit)
    if (finalIdentity.artifactSha256 !== provenance.artifactSha256 || finalIdentity.runnerSha256 !== provenance.runnerSha256) {
      throw new Error('candidate build or runner changed during the canary')
    }
  } catch (error) {
    runError = error instanceof Error ? error.message : String(error)
  } finally {
    cleanupReport = await cleanup(started, env, plan, root, lock)
    writeFileSync(join(options.out, 'cleanup.json'), JSON.stringify(cleanupReport, null, 2), { flag: 'wx' })
  }
  writeFileSync(join(options.out, 'results.json'), JSON.stringify({ runId, provenance, results, cleanup: cleanupReport, runError }, null, 2), { flag: 'wx' })
  return formatCanaryReport(provenance, results, cleanupReport, runError)
}

/** The canary project's Claude settings: the candidate's hooks, and its Codorq MCP tools allowed. */
export function claudeProjectSettings(candidate) {
  const hook = (name) => [{ hooks: [{ type: 'command', command: shellCommand([join(candidate, 'scripts', 'hooks', name)]) }] }]
  return {
    permissions: { allow: ['mcp__codorq'] },
    hooks: {
      SessionStart: hook('claude-session-start.sh'),
      UserPromptSubmit: hook('claude-user-prompt-submit.sh'),
      Stop: hook('claude-post-response.sh'),
      SessionEnd: hook('claude-session-end.sh')
    }
  }
}

function writeClaudeProjectSettings(plan, candidate) {
  mkdirSync(join(plan.workspaceDir, '.claude'), { recursive: true })
  const path = join(plan.workspaceDir, '.claude', 'settings.json')
  writeFileSync(path, JSON.stringify(claudeProjectSettings(candidate), null, 2), { flag: 'wx', mode: 0o600 })
  return { path, identity: lstatSync(path) }
}

/** tmux runs the pane command through a shell; quote every argument that is not a plain word. */
export function shellCommand(argv) {
  return argv.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(' ')
}

/** True once the pane text stops changing for stableMs and no first-run screen is showing. */
async function paneSettled(session, env, timeoutMs, stableMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  let since = Date.now()
  while (Date.now() < deadline) {
    const capture = sh('tmux', ['capture-pane', '-p', '-t', session], { env })
    if (capture.status !== 0) return false
    const text = capture.stdout
    if (!text.trim() || classifyUnregisteredPane(text)) return false
    if (text !== last) {
      last = text
      since = Date.now()
    } else if (Date.now() - since >= stableMs) {
      return true
    }
    await sleep(2_000)
  }
  return false
}

function sendCheckIn(session, text, env) {
  // Literal text, then Enter as a separate key: Codex's composer drops an Enter sent with the text.
  expectOk(sh('tmux', ['send-keys', '-t', session, '-l', text], { env }), 'bootstrap check-in text')
  spawnSync('sleep', ['1'])
  expectOk(sh('tmux', ['send-keys', '-t', session, 'Enter'], { env }), 'bootstrap check-in submission')
}

function expectOk(result, label) {
  if (result.status !== 0) throw new Error(`${label} failed: ${(result.stderr || result.stdout).trim().slice(0, 500)}`)
  return result
}

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(1_000)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function psql(plan, containerId, sql) {
  return expectOk(sh('docker', ['exec', containerId, 'psql', '-U', 'canary', '-d', plan.pgDatabase, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], { env: plan.dockerEnv }), 'canary database read').stdout.trim()
}

async function waitForAgents(plan, containerId, families, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  const agents = {}
  while (Date.now() < deadline && families.some((family) => !agents[family])) {
    const rows = psql(plan, containerId, `SELECT a.family, a.id FROM agent_instances a JOIN terminal_bindings b
      ON b.workspace_id = a.workspace_id AND b.agent_id = a.id AND b.session_id = a.session_id
      WHERE a.workspace_id = '${plan.workspaceId}' AND a.status = 'active' AND b.status = 'live'
        AND b.tmux_session_name = 'canary-' || a.family ORDER BY a.registered_at`)
    for (const row of rows.split('\n').filter(Boolean)) {
      const [family, id] = row.split('|')
      if (families.includes(family) && !agents[family]) agents[family] = id
    }
    await sleep(2_000)
  }
  return agents
}

function seedTask(plan, env, candidate, family, agentId) {
  const result = expectOk(sh(process.execPath, [join(candidate, 'dist', 'index.js'), 'task-create', '--title', `Wake canary ${family}`,
    '--status', 'ready', '--workspace', plan.workspaceId, '--agent', 'system',
    '--metadata', JSON.stringify(canaryTaskMetadata(family, agentId))], { env, cwd: candidate }), `${family} task-create`)
  const id = /"id"\s*:\s*"([^"]+)"/.exec(result.stdout)?.[1]
  if (!id) throw new Error(`${family} task-create returned no id`)
  return id
}

/** Metadata for the seeded task; a ready task needs acceptance criteria, a test plan and a role. */
export function canaryTaskMetadata(family, agentId) {
  return {
    requiredRoles: ['dev'],
    assignedAgentId: agentId,
    acceptanceCriteria: [`The ${family} canary agent receives a routine wake and takes this task from ready.`],
    testPlan: ['The wake canary runner checks bound submission, check-in and claim evidence in the canary database.']
  }
}

function readTask(plan, containerId, taskId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) throw new Error('unexpected canary task id')
  const topic = `workspace/${plan.workspaceId}/scheduler`
  const row = psql(plan, containerId, `SELECT jsonb_build_object(
    'metadata', t.metadata_json::jsonb,
    'binding', (SELECT jsonb_build_object('id', b.id, 'agentId', b.agent_id, 'sessionId', b.session_id, 'status', b.status)
      FROM terminal_bindings b WHERE b.workspace_id = '${plan.workspaceId}' AND b.id = t.metadata_json::jsonb->'wakeSubmission'->>'bindingId'),
    'checkIn', (SELECT m.metadata_json::jsonb FROM messages m WHERE m.session_id = '${topic}'
      AND m.role = 'system' AND m.metadata_json::jsonb->>'kind' = 'canary_workspace_my_work'
      AND m.metadata_json::jsonb->>'taskId' = t.id
      AND m.metadata_json::jsonb->>'submissionAttemptId' = t.metadata_json::jsonb->'wakeSubmission'->>'submissionAttemptId'
      ORDER BY m.id LIMIT 1))
    FROM tasks t WHERE t.id = '${taskId}'`)
  if (!row) throw new Error('missing canary task')
  const { metadata, binding, checkIn } = JSON.parse(row)
  const outcome = schedulerWakeOutcome(psql(plan, containerId, `SELECT metadata_json FROM messages WHERE session_id = '${topic}' AND metadata_json::jsonb->>'taskId' = '${taskId}' AND metadata_json::jsonb->>'kind' LIKE 'scheduler_wake_%' ORDER BY id DESC LIMIT 1`))
  return {
    taskId,
    wake: metadata.wakeSubmission,
    binding,
    checkIn,
    assignedAgentId: metadata.assignedAgentId,
    transition: metadata.execution?.lastTransition,
    refusalReason: outcome?.refusal ?? metadata.directedWakeRedeliveryLast?.reason
  }
}

/**
 * The runtime records every wake outcome as a scheduler-topic event. A skipped wake carries the
 * delivery refusal (for example target_claude_composer_unverified) that the task row does not keep.
 */
export function schedulerWakeOutcome(json) {
  if (!json) return null
  const event = JSON.parse(json)
  const kind = typeof event.kind === 'string' ? event.kind.replace(/^scheduler_wake_/, '') : undefined
  return { kind, refusal: kind === 'skipped' && typeof event.reason === 'string' ? event.reason : undefined }
}

function ownedListener(pid, port) {
  const probe = sh('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP:' + port, '-sTCP:LISTEN', '-Fp'])
  return probe.status === 0 && probe.stdout.split('\n').includes('p' + pid)
}

function runningProcesses() {
  const table = readProcessTable(processDeps)
  if (!table.readable) throw new Error('process table unreadable')
  return table.rows
}

function trackRuntime(child) {
  const runtime = { child, pgid: child.pid, members: new Map(), exited: false, error: null }
  child.once('error', error => { runtime.error = error })
  child.once('exit', () => { runtime.exited = true })
  return runtime
}

function rememberRuntime(runtime) {
  if (!runtime?.pgid || runtime.exited) return
  const group = listProcessGroupMembers(runtime.pgid, processDeps)
  if (!group.readable || !group.members.some(member => member.pid === runtime.pgid)) throw new Error('candidate process group not observed')
  for (const member of group.members) runtime.members.set(member.pid, member.birth)
}

function socketFor(root) {
  return join(root, 'tmux', 'tmux-' + process.getuid(), 'default')
}

function readOwnedTmuxServer(root, env) {
  const socket = socketFor(root)
  const stamp = lstatSync(socket, { throwIfNoEntry: false })
  if (!stamp) return null
  if (!stamp.isSocket() || stamp.uid !== process.getuid()) throw new Error('unexpected private tmux socket')
  const pid = Number(expectOk(sh('tmux', ['-S', socket, 'display-message', '-p', '#{pid}'], { env }), 'private tmux server identity').stdout.trim())
  const row = runningProcesses().find(process => process.pid === pid)
  if (!row) throw new Error('private tmux server is not in the process table')
  return { pid, birth: row.birth, socket }
}

function recordGroup(groups, rows, pgid) {
  const group = groups.get(pgid) ?? new Map()
  for (const row of rows) if (row.pgid === pgid) group.set(row.pid, row.birth)
  groups.set(pgid, group)
}

function rememberPaneGroups(started, env) {
  const socket = started.tmux.identity?.socket
  if (!socket) throw new Error('private tmux server identity unavailable')
  const pids = expectOk(sh('tmux', ['-S', socket, 'list-panes', '-a', '-F', '#{pane_dead} #{pane_pid}'], { env }), 'private tmux pane inventory').stdout
  const rows = runningProcesses()
  for (const line of pids.trim().split('\n')) {
    const [dead, pid] = line.split(' ').map(Number)
    if (dead === 1) continue
    const pane = rows.find(row => row.pid === pid)
    if (!pane) throw new Error('live tmux pane process is missing')
    recordGroup(started.paneGroups, rows, pane.pgid)
  }
}

async function closeGroup(pgid, members) {
  const ownPgid = runningProcesses().find(row => row.pid === process.pid)?.pgid
  if (!ownPgid) throw new Error('runner process group unknown')
  const outcome = await drainProcessGroup(pgid, { ...processDeps, ownPgid, recordedMembers: members,
    signalGroup: (group, signal) => process.kill(-group, signal), now: Date.now, sleep })
  // Give killed children a bounded opportunity to be reaped, then prove absence again.
  for (let attempt = 0; attempt < 20; attempt++) {
    const current = listProcessGroupMembers(pgid, processDeps)
    if (!current.readable) break
    if (current.pids.length === 0) return { ok: true, ...outcome }
    if (outcome.survivors === null) break
    await sleep(100)
  }
  return { ok: false, ...outcome }
}

function removeOwned(path, before, directory = false) {
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (!current) return { ok: true, alreadyAbsent: true }
  if (current.ino !== before.ino || current.dev !== before.dev) return { ok: false, error: 'path ownership changed' }
  if (directory) rmSync(path, { recursive: true })
  else unlinkSync(path)
  return { ok: !lstatSync(path, { throwIfNoEntry: false }) }
}

function ownedContainerIds(plan, env) {
  const result = expectOk(sh('docker', ['ps', '-a', '--no-trunc', '--filter', 'label=' + plan.pgContainer.label,
    '--format', '{{.ID}}'], { env }), 'canary container inventory')
  const ids = result.stdout.trim().split(/\s+/).filter(Boolean)
  if (!ids.every(id => /^[a-f0-9]{64}$/.test(id)) || ids.length > 1) throw new Error('ambiguous canary container custody')
  return ids
}

async function cleanup(started, env, plan, root, lock) {
  const cleanup = await settleCanaryCleanup({
    tmux: async () => {
      if (!started.tmux) return { ok: true, started: false }
      const identity = readOwnedTmuxServer(root, env)
      const prior = started.tmux.identity
      if (identity) {
        if (prior && (identity.pid !== prior.pid || identity.birth !== prior.birth)) throw new Error('private tmux server identity changed')
        started.tmux.identity = identity
        let inventoryError
        try { rememberPaneGroups(started, env) } catch (error) { inventoryError = String(error) }
        expectOk(sh('tmux', ['-S', identity.socket, 'kill-server'], { env }), 'private tmux shutdown')
        if (inventoryError) throw new Error(inventoryError)
      }
      const server = identity ?? prior
      for (let attempt = 0; attempt < 20; attempt++) {
        if (!lstatSync(socketFor(root), { throwIfNoEntry: false }) &&
          !(server && runningProcesses().some(row => row.pid === server.pid && row.birth === server.birth))) return { ok: true }
        await sleep(100)
      }
      return { ok: false, error: 'private tmux server still present' }
    },
    runtime: async () => {
      if (!started.runtime) return { ok: true, started: false }
      const { pgid, members, error } = started.runtime
      if (!pgid) return { ok: Boolean(error), error: error?.message }
      if (!members.size) rememberRuntime(started.runtime)
      return closeGroup(pgid, members)
    },
    panes: async () => {
      // Session hooks can fork detached subscribers. Match the exact run marker without
      // persisting process environments, then use birth-stamped process groups for closure.
      if (!started.tmux) return { ok: true, started: false }
      const rows = runningProcesses()
      const marked = expectOk(sh('ps', ['eww', '-A', '-o', 'pid=,command=']), 'canary process inventory').stdout
      for (const line of marked.split('\n')) {
        if (!line.includes(' CODORQ_WAKE_CANARY_RUN_ID=' + plan.runId + ' ') &&
          !line.endsWith(' CODORQ_WAKE_CANARY_RUN_ID=' + plan.runId)) continue
        const pid = Number(/^\s*(\d+)\s/.exec(line)?.[1])
        const row = rows.find(entry => entry.pid === pid)
        if (row) recordGroup(started.paneGroups, rows, row.pgid)
      }
      const groups = await settleCanaryCleanup(Object.fromEntries([...started.paneGroups].map(([pgid, members]) =>
        [pgid, () => closeGroup(pgid, members)])))
      return groups
    },
    postgres: () => {
      if (!started.containerAttempted) return { ok: true, started: false }
      for (const id of ownedContainerIds(plan, started.dockerEnv)) {
        if (started.containerId && started.containerId !== id) throw new Error('canary container identity changed')
        expectOk(sh('docker', ['rm', '-f', id], { env: started.dockerEnv }), 'canary container removal')
      }
      return { ok: ownedContainerIds(plan, started.dockerEnv).length === 0 }
    },
    claudeSettings: () => started.settings ? removeOwned(started.settings.path, started.settings.identity) : { ok: true, created: false }
  })
  const scratch = await settleCanaryCleanup({
    root: () => !root ? { ok: true, created: false } : cleanup.ok && started.root ?
      removeOwned(root, started.root, true) : { ok: false, error: 'scratch retained for incomplete cleanup' },
    lock: () => cleanup.ok ? removeOwned(lock.path, lock.identity) : { ok: false, error: 'canary HOME lock retained for incomplete cleanup' }
  })
  return { ok: cleanup.ok && scratch.ok, steps: { ...cleanup.steps, ...scratch.steps } }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseCanaryArgs(process.argv.slice(2))
  if (!options.run) {
    const root = join(tmpdir(), 'codorq-wake-canary-dryrun')
    const plan = buildCanaryPlan({ runId: 'dryrun', root, candidate: join(root, 'candidate'),
      families: options.families, canaryHome: options.canaryHome, mcpPort: 28787, webPort: 24173, pgPort: 25432, pgPassword: '<generated>' })
    process.stdout.write(`${JSON.stringify({ sourceCheckout: options.candidate, ...plan }, null, 2)}\nDry run only. Add --run after operator approval.\n`)
  } else {
    const report = await runCanary(options)
    writeFileSync(join(options.out, 'REPORT.txt'), `${report.text}\n`, { flag: 'wx' })
    process.stdout.write(`${report.text}\n`)
    process.exitCode = report.ok ? 0 : 1
  }
}
