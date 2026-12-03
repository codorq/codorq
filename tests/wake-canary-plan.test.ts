import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCanaryPlan, buildIsolatedCanaryCandidate, familyVerdict, formatCanaryReport, parseCanaryArgs } from '../scripts/wake-canary.mjs'
import { canaryIsolationViolations } from '../scripts/lib/wake-canary-isolation.mjs'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'op')

const plan = buildCanaryPlan({
  runId: 'r1',
  root: '/tmp/codorq-wake-canary-r1',
  candidate: '/work/candidate',
  families: ['claude', 'codex', 'antigravity'],
  canaryHome: `${macHome}/.codorq-wake-canary-home`,
  mcpPort: 21001,
  webPort: 21002,
  pgPort: 21003,
  pgPassword: 'pw'
})

test('the plan passes the isolation guard and keeps every path inside the canary root', () => {
  assert.deepEqual(canaryIsolationViolations(plan, { operatorCodorqDir: `${macHome}/.codorq`, operatorPgDatabases: ['codorq'], listeningPorts: [8787, 4173] }), [])
  assert.equal(plan.pgDatabase, 'codorq_canary_r1')
  assert.equal(plan.env.TMUX_TMPDIR, '/tmp/codorq-wake-canary-r1/tmux')
  assert.match(plan.env.CODORQ_PG_URL, /@127\.0\.0\.1:21003\/codorq_canary_r1$/)
  assert.deepEqual(plan.commands.up.slice(2), ['up', '--mcp-port', '21001', '--web-port', '21002', '--socket', '/tmp/codorq-wake-canary-r1/codorq/channel.sock'])
})

test('a clean build uses committed source and leaves the serving checkout dist intact', () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'cq-canary-build-')))
  try {
    const candidate = join(fixture, 'serving')
    const root = join(fixture, 'run')
    const out = join(fixture, 'evidence')
    for (const dir of [candidate, root, out]) mkdirSync(dir)
    const env = { PATH: process.env.PATH, HOME: fixture, GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args: string[]) => execFileSync('git', args, { cwd: candidate, env, encoding: 'utf8' }).trim()
    git('init', '-q')
    writeFileSync(join(candidate, '.gitignore'), 'dist/\nnode_modules/\n')
    writeFileSync(join(candidate, 'source.txt'), 'exact committed source')
    git('add', '.gitignore', 'source.txt')
    git('-c', 'user.name=Canary Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture')
    const commit = git('rev-parse', 'HEAD')

    const existingDist = join(candidate, 'dist')
    mkdirSync(existingDist)
    writeFileSync(join(existingDist, 'index.js'), 'serving bytes')
    const builder = join(candidate, 'node_modules', 'tsup', 'dist')
    mkdirSync(builder, { recursive: true })
    writeFileSync(join(builder, 'cli-default.js'), `
const fs = require('node:fs')
if (!process.argv.includes('--clean')) throw Error('expected a clean build')
fs.rmSync('dist', { recursive: true, force: true })
fs.mkdirSync('dist')
fs.copyFileSync('source.txt', 'dist/index.js')
`)

    const provenance = buildIsolatedCanaryCandidate({ candidate, commit, root, out }, env)
    assert.equal(provenance.commit, commit)
    assert.match(provenance.artifactSha256, /^[a-f0-9]{64}$/)
    assert.equal(readFileSync(join(root, 'candidate', 'dist', 'index.js'), 'utf8'), 'exact committed source')
    assert.equal(readFileSync(join(existingDist, 'index.js'), 'utf8'), 'serving bytes')
    assert.equal(git('status', '--porcelain'), '')
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('Claude loads only the canary project settings and MCP config; Codex and Antigravity use the canary HOME', () => {
  const [claude, codex, antigravity] = plan.panes
  assert.deepEqual(claude.command, ['claude', '--setting-sources', 'project', '--strict-mcp-config', '--mcp-config', '/tmp/codorq-wake-canary-r1/mcp.json'])
  assert.deepEqual(claude.env, {})
  assert.equal(claude.setup, null)
  assert.equal(plan.env.HOME, `${macHome}/.codorq-wake-canary-home`)
  assert.equal(codex.env.CODEX_HOME, `${macHome}/.codorq-wake-canary-home/.codex`)
  assert.deepEqual(codex.setup?.slice(2), ['agent-setup', '--agent', 'codex', '--root', '/work/candidate', '--mcp-url', 'http://127.0.0.1:21001/mcp'])
  assert.deepEqual(antigravity.command, ['agy', '--settings', '{"permissions":{"allow":["mcp(codorq/*)"]}}', '--add-dir', `${macHome}/.codorq-wake-canary-home`, '--add-dir', '/tmp/codorq-wake-canary-r1'])
  assert.deepEqual(codex.command, ['codex', '-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=true',
    '-c', 'approval_policy="on-request"', '-c', 'mcp_servers.codorq.default_tools_approval_mode="approve"', '-c', 'notice.hide_rate_limit_model_nudge=true'])
})

const actor = { agentId: 'c1', bindingId: 'binding-1', sessionId: 'session-1', submissionAttemptId: 'attempt-1' }
const observation = {
  agentId: 'c1',
  taskId: 'task-1',
  assignedAgentId: 'c1',
  wake: { ...actor, state: 'inserted', terminalSubmissionVerified: true, taskStatus: 'ready', insertedAt: '2026-11-22T12:00:00.000Z' },
  checkIn: { ...actor, taskId: 'task-1', at: '2026-11-22T12:00:01.000Z' },
  binding: { id: 'binding-1', agentId: 'c1', sessionId: 'session-1', status: 'live' },
  transition: { from: 'ready', to: 'in_progress', actorAgentId: 'c1', at: '2026-11-22T12:00:02.000Z' }
}

test('a family needs terminal submission, its own post-wake check-in and the real claim', () => {
  assert.deepEqual(familyVerdict(observation), { status: 'PASS', reason: null })
  assert.equal(familyVerdict({}).reason, 'agent_not_registered')
  assert.equal(familyVerdict({ ...observation, wake: { ...observation.wake, state: 'verified', terminalSubmissionVerified: false } }).reason, 'no_verified_routine_wake')
  assert.equal(familyVerdict({ ...observation, checkIn: undefined }).reason, 'no_check_in_for_wake_attempt')
  assert.equal(familyVerdict({ ...observation, checkIn: { ...observation.checkIn, at: '' } }).reason, 'invalid_wake_check_in_claim_order')
  assert.equal(familyVerdict({ ...observation, checkIn: { ...observation.checkIn, at: observation.wake.insertedAt } }).reason, 'invalid_wake_check_in_claim_order')
  for (const key of ['taskId', 'agentId', 'sessionId', 'bindingId', 'submissionAttemptId']) {
    assert.equal(familyVerdict({ ...observation, checkIn: { ...observation.checkIn, [key]: 'unrelated' } }).reason, 'no_check_in_for_wake_attempt')
  }
  assert.equal(familyVerdict({ ...observation, binding: { ...observation.binding, status: 'stale' } }).reason, 'wake_recipient_binding_mismatch')
  assert.equal(familyVerdict({ ...observation, transition: { ...observation.transition, to: 'blocked' } }).reason, 'no_claim_by_wake_recipient')
  assert.equal(familyVerdict({ ...observation, transition: { ...observation.transition, actorAgentId: 'other' } }).reason, 'no_claim_by_wake_recipient')
  assert.equal(familyVerdict({ ...observation, transition: { ...observation.transition, at: observation.wake.insertedAt } }).reason, 'invalid_wake_check_in_claim_order')
})

test('activation requires one PASS per family, exact provenance and verified cleanup', () => {
  const provenance = { commit: 'a'.repeat(40), artifactSha256: 'b'.repeat(64), runnerSha256: 'c'.repeat(64) }
  const pass = { status: 'PASS', reason: null }
  const results = ['claude', 'codex', 'antigravity'].map(family => ({ family, verdict: pass }))
  assert.equal(formatCanaryReport(provenance, results, { ok: true }).ok, true)
  assert.equal(formatCanaryReport(provenance, results.slice(1), { ok: true }).ok, false)
  assert.equal(formatCanaryReport(provenance, [results[0], results[0], results[1]], { ok: true }).ok, false)
  assert.equal(formatCanaryReport({ ...provenance, artifactSha256: 'stale' }, results, { ok: true }).ok, false)
  assert.equal(formatCanaryReport(provenance, results, { ok: false }).ok, false)
  assert.equal(formatCanaryReport(provenance, results, { ok: true }, 'unexpected stop').ok, false)
})

test('arguments are validated before anything starts', () => {
  assert.throws(() => parseCanaryArgs(['--out', '/o']), /--candidate/)
  assert.throws(() => parseCanaryArgs(['--candidate', '/c', '--out', '/o', '--families', 'claude,gemini']), /unknown families: gemini/)
  const parsed = parseCanaryArgs(['--candidate', '/c', '--out', '/o', '--families', 'claude'])
  assert.deepEqual([parsed.families, parsed.run], [['claude'], false])
  assert.throws(() => parseCanaryArgs(['--candidate', '/c', '--out', '/o', '--families', 'claude,claude']), /distinct/)
  assert.throws(() => parseCanaryArgs(['--candidate', '/c', '--out', '/o', '--run']), /--commit/)
})

test('the canary never inherits the caller tmux server or Codorq identity', async () => {
  const { canaryBaseEnv } = await import('../scripts/wake-canary.mjs')
  assert.deepEqual(canaryBaseEnv({ PATH: '/bin', HOME: '/h', TMUX: '/tmp/tmux-501/default,1,2', TMUX_PANE: '%73', CODORQ_AGENT_ID: 'a', CODORQ_PG_URL: 'x' }),
    { PATH: '/bin' })
})

test('a pane stuck on a first-run screen names that screen instead of agent_not_registered', async () => {
  const { classifyUnregisteredPane } = await import('../scripts/wake-canary.mjs')
  // Excerpts captured by live run A attempt 2 (task 71dff89c).
  assert.equal(classifyUnregisteredPane(' ❯ No, exit\n   Yes, I trust this folder\n Enter to confirm · Esc to cancel'), 'claude_workspace_trust_prompt')
  assert.equal(classifyUnregisteredPane('Welcome to Antigravity CLI!\nChoose your color scheme:\n  > terminal'), 'antigravity_first_run_setup')
  assert.equal(classifyUnregisteredPane('› Ask Codex to do anything'), null)
  assert.deepEqual(familyVerdict({ setupBlock: 'claude_workspace_trust_prompt' }), { status: 'FAIL', reason: 'claude_workspace_trust_prompt' })
})

test('panes start in the persistent trusted canary workspace; only Codex and Antigravity get a registration check-in', () => {
  assert.equal(plan.workspaceDir, `${macHome}/.codorq-wake-canary-home/workspace`)
  assert.ok(plan.commands.workspace.includes(`${macHome}/.codorq-wake-canary-home/workspace`))
  assert.deepEqual(plan.panes.map((pane: { family: string, bootstrap: string | null }) => [pane.family, pane.bootstrap]), [['claude', null], ['codex', 'c'], ['antigravity', 'c']])
  assert.ok(plan.socketPath.startsWith(plan.canaryRoot), 'sockets stay under the short per-run root')
})

test('the seeded task carries what a ready task needs: acceptance criteria, a test plan and a role', async () => {
  const { canaryTaskMetadata } = await import('../scripts/wake-canary.mjs')
  const metadata = canaryTaskMetadata('claude', 'claude-canary-r1-1')
  assert.equal(metadata.assignedAgentId, 'claude-canary-r1-1')
  assert.deepEqual(metadata.requiredRoles, ['dev'])
  assert.ok(Array.isArray(metadata.acceptanceCriteria) && metadata.acceptanceCriteria.length > 0)
  assert.ok(Array.isArray(metadata.testPlan) && metadata.testPlan.length > 0)
})

test('the canary Claude project allows only the Codorq MCP tools and runs the candidate hooks', async () => {
  const { claudeProjectSettings } = await import('../scripts/wake-canary.mjs')
  const settings = claudeProjectSettings('/work/candidate')
  assert.deepEqual(settings.permissions, { allow: ['mcp__codorq'] })
  assert.equal(settings.hooks.SessionStart[0].hooks[0].command, '/work/candidate/scripts/hooks/claude-session-start.sh')
})

test('pane commands survive the shell tmux runs them through, and the agy permission prompt is named', async () => {
  const { shellCommand, classifyUnregisteredPane, ANTIGRAVITY_SESSION_SETTINGS } = await import('../scripts/wake-canary.mjs')
  const { spawnSync } = await import('node:child_process')
  const argv = ['agy', '--settings', ANTIGRAVITY_SESSION_SETTINGS, "it's"]
  const echoed = spawnSync('/bin/sh', ['-c', `printf '%s\\n' ${shellCommand(argv.slice(1))}`], { encoding: 'utf8' }).stdout
  assert.deepEqual(echoed.trimEnd().split('\n'), argv.slice(1))
  assert.equal(shellCommand(['claude', '--setting-sources', 'project']), 'claude --setting-sources project')
  // Captured by live run A attempt 3.
  assert.equal(classifyUnregisteredPane("  3. Yes, and always allow tool 'codorq/workspace_bootstrap' (Persist to\nsettings.json)"), 'antigravity_tool_permission_prompt')
})

test('a skipped scheduler wake supplies the delivery refusal, and approval prompts are named', async () => {
  const { schedulerWakeOutcome, classifyUnregisteredPane } = await import('../scripts/wake-canary.mjs')
  assert.deepEqual(schedulerWakeOutcome(JSON.stringify({ kind: 'scheduler_wake_skipped', reason: 'target_claude_composer_unverified' })),
    { kind: 'skipped', refusal: 'target_claude_composer_unverified' })
  assert.deepEqual(schedulerWakeOutcome(JSON.stringify({ kind: 'scheduler_wake_sent', reason: 'ready_task' })), { kind: 'sent', refusal: undefined })
  assert.equal(schedulerWakeOutcome(''), null)
  assert.deepEqual(familyVerdict({ agentId: 'a1', taskStatus: 'ready', refusalReason: 'target_claude_composer_unverified' }),
    { status: 'FAIL', reason: 'target_claude_composer_unverified' })
  // Captured by live run A attempt 4.
  assert.equal(classifyUnregisteredPane('  Allow the codorq MCP server to run tool "workspace_resolve_by_path"?'), 'codex_mcp_approval_prompt')
  assert.equal(classifyUnregisteredPane('Reason: outside workspace\nAllow access to this file?\n> 1. Yes, allow access'), 'antigravity_file_access_prompt')
  assert.deepEqual(familyVerdict({ agentId: 'a1', setupBlock: 'antigravity_file_access_prompt' }), { status: 'FAIL', reason: 'antigravity_file_access_prompt' })
  assert.equal(classifyUnregisteredPane('› 1. Switch to gpt-6-luna                   Fast and affordable model for easier\n  2. Keep current model'), 'codex_rate_limit_model_prompt')
})

test('owned paths reject aliases, existing artifacts and operator workspace overlap', async () => {
  const { validateCanaryPaths, assertOwnedDirectoryTree, reserveCanaryPaths } = await import('../scripts/lib/wake-canary-custody.mjs')
  const { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const root = mkdtempSync('/tmp/cq-paths-')
  try {
    const [candidate, operatorHome, operatorData, runner, out, canaryHome] = ['candidate', 'operator', 'operator-data', 'runner', 'result', 'canary'].map(name => join(root, name))
    mkdirSync(join(canaryHome, 'workspace'), { recursive: true })
    const args = { candidate, operatorHome, operatorData, runner, out, canaryHome }
    assert.throws(() => validateCanaryPaths(args), /ownership marker/)
    writeFileSync(join(canaryHome, '.codorq-wake-canary-home'), 'codorq-wake-canary-home-v1')
    assert.doesNotThrow(() => validateCanaryPaths(args))
    assert.doesNotThrow(() => assertOwnedDirectoryTree(canaryHome))
    const alias = join(root, 'alias')
    symlinkSync(canaryHome, alias)
    assert.throws(() => validateCanaryPaths({ ...args, canaryHome: alias }), /symbolic link/)
    assert.throws(() => validateCanaryPaths({ ...args, out: join(operatorData, 'evidence') }), /protected files/)
    reserveCanaryPaths(out, canaryHome)
    assert.throws(() => validateCanaryPaths(args), /evidence directory already exists/)
    assert.throws(() => reserveCanaryPaths(join(root, 'other-run'), canaryHome), /EEXIST/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runtime log paths are literal and previously captured evidence cannot be overwritten', async () => {
  const { spawnCanaryRuntime } = await import('../scripts/lib/wake-canary-custody.mjs')
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { EventEmitter } = await import('node:events')
  const { join } = await import('node:path')
  const root = mkdtempSync('/tmp/cq-log-')
  try {
    const logPath = join(root, 'run (one) & second.log')
    const options = { cwd: root, env: {}, logPath }
    const child = spawnCanaryRuntime([process.execPath, '-e', 'console.log("done")'], options)
    assert.deepEqual(await EventEmitter.once(child, 'exit'), [0, null])
    assert.equal(readFileSync(logPath, 'utf8').trim(), 'done')
    assert.throws(() => spawnCanaryRuntime([process.execPath], options), /EEXIST/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('one teardown failure does not suppress other teardown outcomes', async () => {
  const { settleCanaryCleanup } = await import('../scripts/lib/wake-canary-custody.mjs')
  const completed: string[] = []
  const report = await settleCanaryCleanup({
    config: () => { throw new Error('config changed') },
    runtime: () => { completed.push('runtime'); return { ok: false } },
    database: () => { completed.push('database'); return { ok: true } }
  })
  assert.equal(report.ok, false)
  assert.deepEqual(completed, ['runtime', 'database'])
  assert.deepEqual(report.steps, { config: { ok: false, error: 'config changed' }, runtime: { ok: false }, database: { ok: true } })
})

test('the dist fingerprint detects changed executable bytes and rejects symlinked chunks', async () => {
  const { hashCanaryFiles } = await import('../scripts/lib/wake-canary-custody.mjs')
  const { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const root = mkdtempSync('/tmp/cq-dist-')
  try {
    mkdirSync(join(root, 'dist'))
    const entry = join(root, 'dist', 'index.js')
    writeFileSync(entry, 'fresh')
    const hash = hashCanaryFiles(root, ['dist'])
    writeFileSync(entry, 'stale')
    assert.notEqual(hashCanaryFiles(root, ['dist']), hash)
    symlinkSync(entry, join(root, 'dist', 'alias.js'))
    assert.throws(() => hashCanaryFiles(root, ['dist']), /non-regular file/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
