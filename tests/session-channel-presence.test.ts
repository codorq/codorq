import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { buildIsolatedScriptEnv } from './support/isolated-script-env.js'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'example')

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const repoRoot = join(__dirname, '..')

/**
 * Builds a self-contained sandbox of scripts/ + dist/ where dist/index.js is a stub
 * that logs every invocation. session-channel-presence.mjs resolves distEntry via
 * `join(rootDir, 'dist', 'index.js')` where rootDir = join(__dirname, '..'), so a
 * temp dir laid out as `<root>/scripts/session-channel-presence.mjs` + `<root>/dist/index.js`
 * lets us drive the real script while observing every dist subprocess.
 */
function setupSandbox(): { root: string; stubLog: string; stateDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'codorq-presence-it-'))
  const scriptsDir = join(root, 'scripts')
  const libDir = join(scriptsDir, 'lib')
  const distDir = join(root, 'dist')
  const stateDir = join(root, 'state')
  mkdirSync(scriptsDir, { recursive: true })
  mkdirSync(libDir, { recursive: true })
  mkdirSync(distDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  copyFileSync(
    join(repoRoot, 'scripts', 'session-channel-presence.mjs'),
    join(scriptsDir, 'session-channel-presence.mjs')
  )
  copyFileSync(
    join(repoRoot, 'scripts', 'agent-tab-title.mjs'),
    join(scriptsDir, 'agent-tab-title.mjs')
  )
  copyFileSync(
    join(repoRoot, 'scripts', 'codex-notify.mjs'),
    join(scriptsDir, 'codex-notify.mjs')
  )
  // Copy scripts/lib wholesale rather than naming each module. The scripts under test
  // spawn one another, so a lib added to an import graph but missed here fails inside a
  // child process with stdio 'ignore' — the parent still exits 0 and the assertion that
  // fails is about a missing side effect, which reads like a product defect. That is how
  // current-wezterm-pane.mjs (de542001) left four title-sync tests red.
  cpSync(join(repoRoot, 'scripts', 'lib'), libDir, { recursive: true })

  const stubLog = join(root, 'stub-invocations.log')
  writeFileSync(join(scriptsDir, 'channel-presence-heartbeat.mjs'), '#!/usr/bin/env node\nprocess.exit(0)\n')
  writeFileSync(join(scriptsDir, 'channel-inbox-poller.mjs'), `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(stubLog)}, process.argv.slice(1).join('\\u0001') + '\\n')
process.exit(0)
`)
  const stubContent = `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
const argv = process.argv.slice(2)
appendFileSync(${JSON.stringify(stubLog)}, argv.join('\\u0001') + '\\n')
const subcommand = argv[0]
if (subcommand === 'workspace-my-work') {
  if (process.env.CODORQ_TEST_WORKSPACE_MY_WORK_OK === '0') {
    process.stdout.write(JSON.stringify({ ok: false, agentId: 'cached-agent', workspaceId: 'cached-ws' }))
  } else {
    process.stdout.write(JSON.stringify({ ok: true, agentId: 'cached-agent', workspaceId: 'cached-ws' }))
  }
} else if (subcommand === 'workspace-bootstrap') {
  process.stdout.write(JSON.stringify({ ok: true, bootstrap: { agents: [] } }))
} else if (subcommand === 'workspace-resolve') {
  if (process.env.CODORQ_TEST_WORKSPACE_RESOLVE_FAIL === '1') {
    process.stderr.write('Postgres at 127.0.0.1:5432 does not support SSL connections (password=SECRET_SENTINEL_f48fb087)')
    process.exit(1)
  }
  const projectIndex = argv.indexOf('--project')
  const project = projectIndex >= 0 ? argv[projectIndex + 1] : ''
  const id = project.includes('/catalog') ? 'orb1-web' : (project.includes('/web-status') ? 'web-status' : null)
  process.stdout.write(JSON.stringify({ ok: true, workspace: id ? { id, title: id } : null }))
} else if (subcommand === 'agent-register') {
  if (process.env.CODORQ_TEST_AGENT_REGISTER_FAIL === '1') {
    process.stderr.write('agent-register simulated collision failure')
    process.exit(1)
  } else if (process.env.CODORQ_TEST_AGENT_REGISTER_NO_ID === '1') {
    process.stdout.write(JSON.stringify({ ok: false }))
  } else {
    const familyIndex = argv.indexOf('--family')
    const family = familyIndex >= 0 ? argv[familyIndex + 1] : 'agent'
    const agent = { id: family + '-codorq-runtime-99' }
    if (process.env.CODORQ_TEST_AGENT_REGISTER_DISPLAY_NAME) {
      agent.displayName = process.env.CODORQ_TEST_AGENT_REGISTER_DISPLAY_NAME
    }
    process.stdout.write(JSON.stringify({ agent }))
  }
} else if (subcommand === 'pane-agent-resolve') {
  if (process.env.CODORQ_TEST_PANE_RESOLVE_FAIL === '1') process.exit(7)
  const titleQuery = !argv.includes('--workspace') && !argv.includes('--family')
  const agentId = process.env.CODORQ_TEST_PANE_AGENT_RESOLVE_ID || (titleQuery ? process.env.CODORQ_TEST_TITLE_OWNER_ID : undefined)
  const sessionId = process.env.CODORQ_TEST_PANE_AGENT_RESOLVE_SESSION_ID
  // Simulates the live binding only becoming visible AFTER the (failed) register attempt:
  // not-found on the first pane-agent-resolve call, found on every call after that.
  const afterFailMarker = process.env.CODORQ_TEST_PANE_AGENT_RESOLVE_AFTER_REGISTER_FAIL_MARKER
  if (afterFailMarker && !existsSync(afterFailMarker)) {
    writeFileSync(afterFailMarker, '1')
    process.stdout.write(JSON.stringify({ ok: false, reason: 'not_found' }))
    process.exit(0)
  }
  if (agentId) {
    const res = { ok: true, agentId, workspaceId: process.env.CODORQ_WORKSPACE_ID || 'codorq-runtime', evidence: ['runtime_session.primaryPaneId'] }
    if (sessionId) Object.assign(res, { sessionId })
    process.stdout.write(JSON.stringify(res))
  } else {
    process.stdout.write(JSON.stringify({ ok: false, reason: 'not_found' }))
  }
} else if (subcommand === 'pane-rotation-retire') {
  if (process.env.CODORQ_TEST_RETIRE_CHECK_FAIL === '1') process.exit(19)
  process.stdout.write(JSON.stringify({ ok: true, retired: process.env.CODORQ_TEST_RETIRE_RESULT !== 'false' }))
} else if (subcommand === 'agent-unregister') {
  if (process.env.CODORQ_TEST_UNREGISTER_NO_ACK === '1') process.exit(0)
  process.stdout.write(JSON.stringify({ ok: true }))
} else if (subcommand === 'channel-register') {
  if (process.env.CODORQ_TEST_CHANNEL_REGISTER_FAIL === '1') {
    process.stderr.write('channel socket unavailable')
    process.exit(19)
  }
  process.stdout.write(JSON.stringify({ registration: { registrationId: 'stub-reg', heartbeatIntervalMs: 30000 } }))
} else if (subcommand === 'lifecycle-capture') {
  if (process.env.CODORQ_TEST_LIFECYCLE_CAPTURE_FAIL === '1') {
    process.stderr.write('capture failed')
    process.exit(23)
  }
  process.stdout.write(JSON.stringify({ ok: true, candidateId: 'candidate-stub' }))
}
process.exit(0)
`
  writeFileSync(join(distDir, 'index.js'), stubContent)
  return { root, stubLog, stateDir }
}

function readInvocations(stubLog: string): string[][] {
  if (!existsSync(stubLog)) return []
  return readFileSync(stubLog, 'utf-8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => line.split(''))
}

test('post-response decision receipt records actual resolver and owner-only refusal branches', () => {
  const scenarios: Array<{ env: Record<string, string>; resolution: string; source: string; registration: string; expectZero: boolean }> = [
    { env: { CODORQ_AGENT_WARM_START_FROM: 'codex-codorq-runtime-22' }, resolution: 'skipped_missing_context', source: 'none', registration: 'refused_no_owner', expectZero: false },
    { env: {}, resolution: 'skipped_missing_context', source: 'none', registration: 'refused_no_owner', expectZero: false },
    { env: { TMUX_PANE: '%940', CODORQ_TEST_PANE_RESOLVE_FAIL: '1' }, resolution: 'error', source: 'none', registration: 'refused_no_owner', expectZero: false },
    { env: { TMUX_PANE: '%940' }, resolution: 'no_result', source: 'none', registration: 'refused_no_owner', expectZero: false },
    { env: { TMUX_PANE: '%940', CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'codex-codorq-runtime-99' }, resolution: 'owner_returned', source: 'pane', registration: 'skipped_owner_returned', expectZero: true }
  ]
  for (const scenario of scenarios) {
    const { root, stateDir, stubLog } = setupSandbox()
    try {
      chmodSync(stateDir, 0o755)
      const run = runPresenceScript({ root, stateDir, agent: 'codex', payload: { source: 'post-response', sessionId: '01900000-0000-7000-8000-000000000001', workspaceId: 'codorq-runtime' }, env: scenario.env })
      if (scenario.expectZero) assert.equal(run.status, 0)
      else assert.notEqual(run.status, 0)
      const receipt = JSON.parse(readFileSync(join(stateDir, 'post-turn-decisions', 'decision-0.receipt'), 'utf8'))
      assert.equal(receipt.resolution, scenario.resolution)
      assert.equal(receipt.warmSource, scenario.source)
      assert.equal(receipt.registration, scenario.registration)
      assert.equal(receipt.retryResolution, 'not_observed')
      assert.equal(readInvocations(stubLog).some((argv) => argv[0] === 'agent-register'), false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})

test('post-response records no-owner refusal before exit without calling agent-register', () => {
  const { root, stateDir, stubLog } = setupSandbox()
  try {
    const run = runPresenceScript({ root, stateDir, agent: 'codex', payload: { source: 'post-response', sessionId: '01900000-0000-7000-8000-000000000002', workspaceId: 'codorq-runtime' }, env: { TMUX_PANE: '%940' } })
    assert.notEqual(run.status, 0)
    assert.match(run.stderr, /post_response_no_owner/)
    const receipt = JSON.parse(readFileSync(join(stateDir, 'post-turn-decisions', 'decision-0.receipt'), 'utf8'))
    assert.equal(receipt.resolution, 'no_result')
    assert.equal(receipt.retryResolution, 'not_observed')
    assert.equal(receipt.registration, 'refused_no_owner')
    assert.equal(readInvocations(stubLog).some((argv) => argv[0] === 'agent-register'), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('startup and unsafe receipt directory keep expected registration and owner-only Stop refusal', () => {
  for (const source of ['startup', 'post-response']) {
    const { root, stateDir, stubLog } = setupSandbox()
    try {
      chmodSync(stateDir, source === 'startup' ? 0o755 : 0o777)
      const run = runPresenceScript({ root, stateDir, agent: 'codex', payload: { source, sessionId: '01900000-0000-7000-8000-000000000003', workspaceId: 'codorq-runtime' } })
      if (source === 'startup') {
        assert.equal(run.status, 0)
        assert.ok(readInvocations(stubLog).some((argv) => argv[0] === 'agent-register'))
      } else {
        assert.notEqual(run.status, 0)
        assert.equal(readInvocations(stubLog).some((argv) => argv[0] === 'agent-register'), false)
      }
      assert.equal(existsSync(join(stateDir, 'post-turn-decisions')), false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})

function providerPsFixture(root: string) {
  const path = join(root, 'provider-ps-fixture')
  writeFileSync(path, '#!/bin/sh\nif [ "$1" = "-o" ] && [ "$2" = "command=" ]; then printf "%s\\n" "$CODORQ_TEST_PROVIDER_COMMAND"; exit 0; fi\nexec "$CODORQ_TEST_PS_DELEGATE" "$@"\n')
  chmodSync(path, 0o700)
  return path
}

function runPresenceScript(input: {
  root: string
  stateDir: string
  agent: string
  payload: Record<string, unknown>
  mode?: 'start' | 'end'
  extraArgs?: string[]
  env?: Record<string, string>
}): { status: number; stdout: string; stderr: string } {
  const scriptPath = join(input.root, 'scripts', 'session-channel-presence.mjs')
  const env = buildIsolatedScriptEnv(input.root, {
    CODORQ_CHANNEL_STATE_DIR: input.stateDir,
    // Keep process-ancestry tests independent of whichever real tmux server runs the suite.
    // Tests that exercise live-pane validation supply their own TMUX and fake tmux/ps PATH.
    ...(input.env?.TMUX_PANE && !input.env.TMUX
      ? { TMUX: `${join(input.root, 'missing-test-tmux-socket')},1,0` }
      : {}),
    ...(input.env || {}),
    CODORQ_TEST_PROVIDER_COMMAND: input.agent + (input.agent === 'opencode' ? ' --session ' : ' --resume ') + String(input.payload.sessionId || input.payload.session_id || ''),
    CODORQ_TEST_PS_DELEGATE: input.env?.CODORQ_SESSION_PRESENCE_PS || 'ps',
    CODORQ_SESSION_PRESENCE_PS: providerPsFixture(input.root)
  })
  const result = spawnSync(
    process.execPath,
    [scriptPath, '--agent', input.agent, '--mode', input.mode || 'start', ...(input.extraArgs || [])],
    {
      cwd: input.root,
      input: JSON.stringify(input.payload),
      env,
      encoding: 'utf-8'
    }
  )
  return { status: result.status ?? -1, stdout: result.stdout || '', stderr: result.stderr || '' }
}

function getAgentRegisterInvocation(stubLog: string): string[] {
  const invocation = readInvocations(stubLog).find((argv) => argv[0] === 'agent-register')
  assert.ok(invocation, 'agent-register must run')
  return invocation
}

function getArg(argv: string[], flag: string): string | null {
  const idx = argv.indexOf(flag)
  return idx >= 0 ? argv[idx + 1] || null : null
}

function installRestoredPaneEvidenceCommands(root: string, includeStalePane = true): string {
  const binDir = join(root, 'fake-pane-bin')
  mkdirSync(binDir, { recursive: true })
  const tmuxPath = join(binDir, 'tmux')
  const psPath = join(binDir, 'ps')
  const panes = includeStalePane
    ? '%900003\\t300\\tcodorq\\t1\\t2\\n%900006\\t600\\tcodorq\\t1\\t3\\n'
    : '%900006\\t600\\tcodorq\\t1\\t3\\n'
  writeFileSync(tmuxPath, `#!/bin/sh
# codorq-test-mock
printf '%b' '${panes}'
`)
  writeFileSync(psPath, `#!/bin/sh
# codorq-test-mock
if [ "$1" = "-axo" ]; then
  printf '%s 600\\n600 1\\n300 1\\n' "$PPID"
  exit 0
fi
exit 1
`)
  chmodSync(tmuxPath, 0o755)
  chmodSync(psPath, 0o755)
  return binDir
}

function runCodexNotifyScript(input: {
  root: string
  stateDir: string
  payload: Record<string, unknown>
  env?: Record<string, string>
  viaArgv?: boolean
}): { status: number; stdout: string; stderr: string } {
  const scriptPath = join(input.root, 'scripts', 'codex-notify.mjs')
  const env = buildIsolatedScriptEnv(input.root, {
    CODORQ_CHANNEL_STATE_DIR: input.stateDir,
    ...(input.env?.TMUX_PANE && !input.env.TMUX
      ? { TMUX: `${join(input.root, 'missing-test-tmux-socket')},1,0` }
      : {}),
    ...(input.env || {}),
    CODORQ_TEST_PROVIDER_COMMAND: 'codex resume ' + String(input.payload.sessionId || input.payload.session_id || input.payload['thread-id'] || ''),
    CODORQ_TEST_PS_DELEGATE: input.env?.CODORQ_SESSION_PRESENCE_PS || 'ps',
    CODORQ_SESSION_PRESENCE_PS: providerPsFixture(input.root)
  })
  const args = [scriptPath]
  let stdinInput = JSON.stringify(input.payload)
  
  if (input.viaArgv) {
    args.push(JSON.stringify(input.payload))
    stdinInput = ''
  }

  const result = spawnSync(
    process.execPath,
    args,
    {
      cwd: input.root,
      input: stdinInput,
      env,
      encoding: 'utf-8'
    }
  )
  return { status: result.status ?? -1, stdout: result.stdout || '', stderr: result.stderr || '' }
}

test('session-channel-presence mode=end logs lifecycle-capture failures', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-end-fail'
    const logDir = join(root, 'capture-logs')
    const statePath = join(stateDir, `claude-${sessionId}.json`)
    writeFileSync(
      statePath,
      JSON.stringify({
        agent: 'claude',
        agentId: 'claude-codorq-runtime-99',
        registrationId: 'claude-codorq-runtime-99',
        workspaceId: 'codorq-runtime',
        sessionId
      })
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      mode: 'end',
      payload: { sessionId },
      env: {
        CODORQ_CAPTURE_LOG_DIR: logDir,
        CODORQ_TEST_LIFECYCLE_CAPTURE_FAIL: '1'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    assert.ok(invocations.some((argv) => argv[0] === 'lifecycle-capture'), 'mode=end should attempt lifecycle capture')
    const logPath = join(logDir, `${new Date().toISOString().slice(0, 10)}.jsonl`)
    const logLines = readFileSync(logPath, 'utf-8').trim().split('\n')
    const latest = JSON.parse(logLines[logLines.length - 1])
    assert.equal(latest.ok, false)
    assert.equal(latest.trigger, 'session_end')
    assert.equal(latest.workspaceId, 'codorq-runtime')
    assert.equal(latest.sessionId, sessionId)
    assert.equal(latest.exitCode, 23)
    assert.equal(latest.stderr, 'capture failed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence model resolution prefers payload over environment', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'codex',
      payload: {
        source: 'startup',
        sessionId: 'sess-model-payload',
        workspaceId: 'codorq-runtime',
        model: 'gpt-5-codex'
      },
      env: {
        CODORQ_AGENT_MODEL: 'gpt-4.1',
        ASSISTANT_AGENT_MODEL: 'assistant-env-model'
      }
    })

    assert.equal(status, 0)
    const registerInvocation = getAgentRegisterInvocation(stubLog)
    assert.equal(getArg(registerInvocation, '--model'), 'gpt-5-codex')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence registration records where the model came from', () => {
  // Task b45211a8: the registered model names its source, so a model taken from the environment
  // rather than the running session can be told apart.
  for (const { payloadModel, env, source } of [
    { payloadModel: 'claude-sonnet-5-5', env: { CODORQ_CLAUDE_AGENT_MODEL: 'claude-fable-5-1' }, source: 'payload' },
    { payloadModel: undefined, env: { CODORQ_CLAUDE_AGENT_MODEL: 'claude-fable-5-1' }, source: 'CODORQ_CLAUDE_AGENT_MODEL' },
    { payloadModel: undefined, env: { CODORQ_AGENT_MODEL: 'claude-fable-5-1' }, source: 'env' }
  ]) {
    const { root, stubLog, stateDir } = setupSandbox()
    try {
      const { status } = runPresenceScript({
        root,
        stateDir,
        agent: 'claude',
        payload: { source: 'startup', sessionId: 'sess-model-source', workspaceId: 'codorq-runtime', ...(payloadModel ? { model: payloadModel } : {}) },
        env
      })

      assert.equal(status, 0)
      const metadata = JSON.parse(getArg(getAgentRegisterInvocation(stubLog), '--metadata') || '{}')
      assert.equal(metadata.modelSource, source, JSON.stringify({ payloadModel, env }))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('session-channel-presence passes --replace-roles only when roles are exported', () => {
  for (const exported of [
    { CODORQ_AGENT_ROLES: 'docs_dev', CODORQ_AGENT_ROLE: '' },
    { CODORQ_AGENT_ROLES: '', CODORQ_AGENT_ROLE: 'docs_dev' }
  ]) {
    const { root, stubLog, stateDir } = setupSandbox()
    try {
      const { status } = runPresenceScript({
        root,
        stateDir,
        agent: 'codex',
        payload: { source: 'startup', sessionId: 'sess-roles-exported', workspaceId: 'codorq-runtime', model: 'gpt-5-codex' },
        env: exported
      })

      assert.equal(status, 0)
      assert.ok(getAgentRegisterInvocation(stubLog).includes('--replace-roles'), JSON.stringify(exported))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId: 'sess-roles-not-exported', workspaceId: 'codorq-runtime', model: 'gpt-5-codex' },
      env: { CODORQ_AGENT_ROLES: '', CODORQ_AGENT_ROLE: '' }
    })

    assert.equal(status, 0)
    assert.equal(getAgentRegisterInvocation(stubLog).includes('--replace-roles'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex notify startup registration passes --replace-roles with the exported roles', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const { status } = runCodexNotifyScript({
      root,
      stateDir,
      payload: { source: 'startup', sessionId: 'sess-notify-replace-roles', workspaceId: 'codorq-runtime', model: 'gpt-5-codex' },
      env: {
        TMUX_PANE: '%900901',
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ROLES: 'docs_dev',
        CODORQ_CHANNEL_INBOX_ENABLED: '0'
      }
    })

    assert.equal(status, 0)
    const notifyRegistration = readInvocations(stubLog).find((argv) =>
      argv[0] === 'agent-register' && JSON.parse(getArg(argv, '--metadata') || '{}').source === 'codex-notify-startup'
    )
    assert.ok(notifyRegistration, 'the notify path must register the startup session')
    assert.equal(getArg(notifyRegistration, '--roles'), 'docs_dev')
    assert.ok(notifyRegistration.includes('--replace-roles'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex startup uses rollout Sol provenance and its own pane on the first registration', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = '01a0ec10-809a-7c11-a9a2-ed7c759ff670'
    const codexHome = join(root, 'codex-home')
    const rolloutDir = join(codexHome, 'sessions', '2026', '09', '29')
    mkdirSync(rolloutDir, { recursive: true })
    writeFileSync(join(rolloutDir, `rollout-2026-09-29T09-28-21-${sessionId}.jsonl`), [
      JSON.stringify({ type: 'session_meta', payload: { session_id: sessionId } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'GPT-5.6-SOL (high)', effort: 'high' } })
    ].join('\n') + '\n')

    const { status } = runCodexNotifyScript({
      root,
      stateDir,
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime', model: 'gpt-5' },
      env: {
        CODEX_HOME: codexHome,
        TMUX_PANE: '%900901',
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ROLES: 'dev',
        CODORQ_CHANNEL_INBOX_ENABLED: '0'
      }
    })

    assert.equal(status, 0)
    const registrations = readInvocations(stubLog).filter((argv) => argv[0] === 'agent-register')
    assert.ok(registrations.length > 0)
    assert.equal(getArg(registrations[0], '--model'), 'gpt-5.6-sol')
    assert.equal(getArg(registrations[0], '--primary-pane-id'), '%900901')
    assert.ok(registrations.every((argv) => getArg(argv, '--session') === sessionId && getArg(argv, '--model') === 'gpt-5.6-sol'))
    assert.equal(readInvocations(stubLog).some((argv) => argv[0] === 'agent-unregister'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex startup canonicalizes displayed GPT-6.1-Sol effort suffixes without storing effort in the model key', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = '01a0ec10-809a-7c11-a9a2-ed7c759ff671'
    const codexHome = join(root, 'codex-home')
    const rolloutDir = join(codexHome, 'sessions', '2026', '09', '29')
    mkdirSync(rolloutDir, { recursive: true })
    writeFileSync(join(rolloutDir, `rollout-2026-09-29T09-28-21-${sessionId}.jsonl`), [
      JSON.stringify({ type: 'session_meta', payload: { session_id: sessionId } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'GPT-6.1-Sol medium', effort: 'medium' } })
    ].join('\n') + '\n')

    const { status } = runCodexNotifyScript({
      root,
      stateDir,
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime', model: 'gpt-6' },
      env: {
        CODEX_HOME: codexHome,
        TMUX: `${join(root, 'missing-tmux-socket')},123,0`,
        TMUX_PANE: '%900927',
        CODORQ_AGENT_REGISTER_METADATA: JSON.stringify({ operatorHint: 'preserved', effortLevel: 'high' }),
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ROLES: 'reviewer',
        CODORQ_CHANNEL_INBOX_ENABLED: '0'
      }
    })

    assert.equal(status, 0)
    const registrations = readInvocations(stubLog).filter((argv) => argv[0] === 'agent-register')
    assert.ok(registrations.length > 0)
    assert.ok(registrations.every((argv) => getArg(argv, '--model') === 'gpt-6.1-sol'))
    assert.ok(registrations.every((argv) => JSON.parse(getArg(argv, '--metadata') || '{}').effortLevel === 'medium'))
    assert.ok(registrations.some((argv) => JSON.parse(getArg(argv, '--metadata') || '{}').operatorHint === 'preserved'))
    assert.ok(registrations.every((argv) => getArg(argv, '--primary-pane-id') === '%900927'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex startup replaces a restored stale TMUX_PANE with its process-owned pane', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const binDir = installRestoredPaneEvidenceCommands(root)
    const sessionId = 'restored-stale-pane-session'
    const { status, stderr } = runCodexNotifyScript({
      root,
      stateDir,
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime', model: 'gpt-5.6-sol' },
      env: {
        PATH: `${binDir}:${process.env.PATH || ''}`,
        CODORQ_SESSION_PRESENCE_TMUX: join(binDir, 'tmux'),
        CODORQ_AGENT_TAB_TITLE_TMUX: join(binDir, 'tmux'),
        TMUX: '/tmp/codorq-test-tmux,123,0',
        TMUX_PANE: '%900003',
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ROLES: 'dev',
        CODORQ_CHANNEL_INBOX_ENABLED: '0'
      }
    })

    assert.equal(status, 0, stderr)
    const registrations = readInvocations(stubLog).filter((argv) => argv[0] === 'agent-register')
    assert.ok(registrations.length > 0)
    assert.ok(registrations.every((argv) => getArg(argv, '--primary-pane-id') === '%900006'), JSON.stringify(registrations))
    assert.equal(registrations.some((argv) => getArg(argv, '--primary-pane-id') === '%900003'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex startup replaces a restored TMUX_PANE absent after renumbering', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const binDir = installRestoredPaneEvidenceCommands(root, false)
    const sessionId = 'restored-renumbered-pane-session'
    const { status, stderr } = runCodexNotifyScript({
      root,
      stateDir,
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime', model: 'gpt-5.6-sol' },
      env: {
        PATH: `${binDir}:${process.env.PATH || ''}`,
        CODORQ_SESSION_PRESENCE_TMUX: join(binDir, 'tmux'),
        CODORQ_AGENT_TAB_TITLE_TMUX: join(binDir, 'tmux'),
        TMUX: '/tmp/codorq-test-tmux,123,0',
        TMUX_PANE: '%99',
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ROLES: 'dev',
        CODORQ_CHANNEL_INBOX_ENABLED: '0'
      }
    })

    assert.equal(status, 0, stderr)
    const registrations = readInvocations(stubLog).filter((argv) => argv[0] === 'agent-register')
    assert.ok(registrations.length > 0)
    assert.ok(registrations.every((argv) => getArg(argv, '--primary-pane-id') === '%900006'), JSON.stringify(registrations))
    assert.equal(registrations.some((argv) => getArg(argv, '--primary-pane-id') === '%99'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex session-start registration canonicalizes a Sol effort variant and binds the supplied process pane', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId: 'sol-pane-start', workspaceId: 'codorq-runtime', model: 'gpt-6-sol/high' },
      env: { TMUX_PANE: '%900902' }
    })
    assert.equal(status, 0)
    const registration = getAgentRegisterInvocation(stubLog)
    assert.equal(getArg(registration, '--model'), 'gpt-6-sol')
    assert.equal(getArg(registration, '--primary-pane-id'), '%900902')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence model resolution uses family-specific and generic environment fallbacks', () => {
  const first = setupSandbox()
  try {
    const { status } = runPresenceScript({
      root: first.root,
      stateDir: first.stateDir,
      agent: 'antigravity',
      payload: {
        source: 'startup',
        sessionId: 'sess-model-family-env',
        workspaceId: 'codorq-runtime'
      },
      env: {
        CODORQ_ANTIGRAVITY_AGENT_MODEL: 'Gemini 3.5 Flash (High)',
        CODORQ_AGENT_MODEL: 'generic-model'
      }
    })

    assert.equal(status, 0)
    const registerInvocation = getAgentRegisterInvocation(first.stubLog)
    assert.equal(getArg(registerInvocation, '--model'), 'Gemini 3.5 Flash (High)')
  } finally {
    rmSync(first.root, { recursive: true, force: true })
  }

  const second = setupSandbox()
  try {
    const { status } = runPresenceScript({
      root: second.root,
      stateDir: second.stateDir,
      agent: 'claude',
      payload: {
        source: 'startup',
        sessionId: 'sess-model-generic-env',
        workspaceId: 'codorq-runtime'
      },
      env: {
        ASSISTANT_AGENT_MODEL: 'opus-4.7'
      }
    })

    assert.equal(status, 0)
    const registerInvocation = getAgentRegisterInvocation(second.stubLog)
    assert.equal(getArg(registerInvocation, '--model'), 'opus-4.7')
  } finally {
    rmSync(second.root, { recursive: true, force: true })
  }
})

test('session-channel-presence keeps an exact Gemini variant label and records its reported effort separately', () => {
  for (const [reported, effort] of [
    ['gemini-4-argon-high', 'high'], ['Gemini 4 Argon (High)', 'high'],
    ['gemini-4-hydrogen-medium', 'medium'], ['Gemini 4 Hydrogen (Xhigh)', 'xhigh']
  ]) {
    const { root, stubLog, stateDir } = setupSandbox()
    try {
      const { status } = runPresenceScript({
        root,
        stateDir,
        agent: 'antigravity',
        payload: { source: 'startup', sessionId: 'sess-model-argon', workspaceId: 'codorq-runtime', model: reported }
      })
      assert.equal(status, 0)
      const registration = getAgentRegisterInvocation(stubLog)
      assert.equal(getArg(registration, '--model'), reported, 'the label stays so an exact operator row still applies')
      assert.equal(JSON.parse(getArg(registration, '--metadata') || '{}').effortLevel, effort, reported)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('session-channel-presence missing model warns without blocking registration', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const { status, stderr } = runPresenceScript({
      root,
      stateDir,
      agent: 'codex',
      payload: {
        source: 'startup',
        sessionId: 'sess-model-missing',
        workspaceId: 'codorq-runtime'
      }
    })

    assert.equal(status, 0)
    const registerInvocation = getAgentRegisterInvocation(stubLog)
    assert.equal(registerInvocation.includes('--model'), false)
    assert.match(stderr, /no model resolved for codex; continuing without --model/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence warm-start priority uses explicit env then CODORQ_AGENT_ID before cached state', () => {
  const explicit = setupSandbox()
  try {
    const sessionId = 'sess-warm-priority-explicit'
    writeFileSync(
      join(explicit.stateDir, `codex-${sessionId}.json`),
      JSON.stringify({
        agent: 'codex',
        agentId: 'codex-cached-agent',
        registrationId: 'cached-reg',
        workspaceId: 'codorq-runtime',
        sessionId,
        tmuxPane: '%900111'
      }, null, 2)
    )

    const { status } = runPresenceScript({
      root: explicit.root,
      stateDir: explicit.stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime' },
      env: {
        TMUX_PANE: '%900111',
        CODORQ_AGENT_WARM_START_FROM: 'codex-explicit-env',
        CODORQ_AGENT_ID: 'codex-current-env',
        CODORQ_AGENT_MODEL: 'gpt-5'
      }
    })

    assert.equal(status, 0)
    const registerInvocation = getAgentRegisterInvocation(explicit.stubLog)
    assert.equal(getArg(registerInvocation, '--warm-start-from'), 'codex-explicit-env')
  } finally {
    rmSync(explicit.root, { recursive: true, force: true })
  }

  const currentEnv = setupSandbox()
  try {
    const sessionId = 'sess-warm-priority-agent-id'
    writeFileSync(
      join(currentEnv.stateDir, `codex-${sessionId}.json`),
      JSON.stringify({
        agent: 'codex',
        agentId: 'codex-cached-agent',
        registrationId: 'cached-reg',
        workspaceId: 'codorq-runtime',
        sessionId,
        tmuxPane: '%900222'
      }, null, 2)
    )

    const { status } = runPresenceScript({
      root: currentEnv.root,
      stateDir: currentEnv.stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime' },
      env: {
        TMUX_PANE: '%900222',
        CODORQ_AGENT_ID: 'codex-current-env',
        CODORQ_AGENT_MODEL: 'gpt-5'
      }
    })

    assert.equal(status, 0)
    const registerInvocation = getAgentRegisterInvocation(currentEnv.stubLog)
    assert.equal(getArg(registerInvocation, '--warm-start-from'), 'codex-current-env')
  } finally {
    rmSync(currentEnv.root, { recursive: true, force: true })
  }
})

test('session-channel-presence warm-starts from the cached identity with pane evidence, and never from a state scan without it', () => {
  const cached = setupSandbox()
  try {
    const sessionId = 'sess-warm-priority-cached'
    writeFileSync(
      join(cached.stateDir, `codex-${sessionId}.json`),
      JSON.stringify({
        agent: 'codex',
        agentId: 'codex-cached-agent',
        registrationId: 'cached-reg',
        workspaceId: 'codorq-runtime',
        sessionId,
        tmuxPane: '%900333'
      }, null, 2)
    )
    writeFileSync(
      join(cached.stateDir, 'codex-older-scan.json'),
      JSON.stringify({
        agent: 'codex',
        agentId: 'codex-scan-agent',
        registrationId: 'scan-reg',
        workspaceId: 'codorq-runtime',
        sessionId: 'older-scan'
      }, null, 2)
    )

    const { status } = runPresenceScript({
      root: cached.root,
      stateDir: cached.stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime' },
      env: {
        TMUX_PANE: '%900333',
        CODORQ_AGENT_MODEL: 'gpt-5'
      }
    })

    assert.equal(status, 0)
    const registerInvocation = getAgentRegisterInvocation(cached.stubLog)
    assert.equal(getArg(registerInvocation, '--warm-start-from'), 'codex-cached-agent')
  } finally {
    rmSync(cached.root, { recursive: true, force: true })
  }

  const scan = setupSandbox()
  try {
    writeFileSync(
      join(scan.stateDir, 'codex-older-scan.json'),
      JSON.stringify({
        agent: 'codex',
        agentId: 'codex-scan-agent',
        registrationId: 'scan-reg',
        workspaceId: 'codorq-runtime',
        sessionId: 'older-scan'
      }, null, 2)
    )

    const { status } = runPresenceScript({
      root: scan.root,
      stateDir: scan.stateDir,
      agent: 'codex',
      payload: {
        source: 'startup',
        sessionId: 'sess-warm-priority-scan',
        workspaceId: 'codorq-runtime'
      },
      env: {
        CODORQ_AGENT_MODEL: 'gpt-5'
      }
    })

    assert.equal(status, 0)
    const registerInvocation = getAgentRegisterInvocation(scan.stubLog)
    // Task 9ae1a432: with no pane evidence an older session's file is not this caller's identity.
    // Replaying it revived the retired 346 onto the Codex lead's session; the server's session-id
    // reclaim resolves the real owner instead.
    assert.equal(getArg(registerInvocation, '--warm-start-from'), null)
  } finally {
    rmSync(scan.root, { recursive: true, force: true })
  }
})

test('session-channel-presence does not replay this session\'s cached id when the notify has no pane evidence', () => {
  // The 2026-10-01 live shape: the Codex notify runs outside tmux, and the channel-state file for
  // the lead's own session still pinned the retired 346, so every turn re-registered 346 onto it.
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-paneless-cached-ghost'
    writeFileSync(
      join(stateDir, `codex-${sessionId}.json`),
      JSON.stringify({
        agent: 'codex',
        agentId: 'codex-retired-ghost',
        registrationId: 'ghost-reg',
        workspaceId: 'codorq-runtime',
        sessionId
      }, null, 2)
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime' },
      env: { CODORQ_AGENT_MODEL: 'gpt-5' }
    })

    assert.equal(status, 0)
    const registerInvocation = getAgentRegisterInvocation(stubLog)
    assert.equal(getArg(registerInvocation, '--warm-start-from'), null)
    assert.equal(getArg(registerInvocation, '--session'), sessionId)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence warm-starts from the live pane binding over this session\'s stale cached id', () => {
  // Ghost-identity regression: after a pane cycles warm-reclaims (503->507->509 on one
  // pane), this session's own cached channel-state still pins the OLD id. The live
  // pane->agent binding is authoritative and must win, so a resume never resurrects the
  // stale id.
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-ghost-rotation'
    writeFileSync(
      join(stateDir, `codex-${sessionId}.json`),
      JSON.stringify({
        agent: 'codex',
        agentId: 'codex-codorq-runtime-507',
        registrationId: 'reg-507',
        workspaceId: 'codorq-runtime',
        sessionId,
        tmuxPane: '%901263'
      }, null, 2)
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime' },
      env: {
        TMUX_PANE: '%901263',
        CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'codex-codorq-runtime-509',
        CODORQ_AGENT_MODEL: 'gpt-5'
      }
    })

    assert.equal(status, 0)
    const registerInvocation = getAgentRegisterInvocation(stubLog)
    assert.equal(
      getArg(registerInvocation, '--warm-start-from'),
      'codex-codorq-runtime-509',
      'live pane binding must win over the stale cached id on the same pane'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence retires a rotated-away ghost occupying the same pane', () => {
  // On (re)bind the hook must actively retire a prior occupant of THIS pane whose id
  // differs from the current one: kill its background heartbeat/poller and unregister
  // its backend identity, then prune its file. Deleting the file alone would leave the
  // ghost's heartbeat beating and blocking dispatch.
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const ghostPath = join(stateDir, 'codex-ghost-session.json')
    writeFileSync(
      ghostPath,
      JSON.stringify({
        agent: 'codex',
        agentId: 'codex-codorq-runtime-507',
        registrationId: 'reg-507',
        workspaceId: 'codorq-runtime',
        sessionId: 'ghost-session',
        tmuxPane: '%901263',
        heartbeatPid: 999999,
        inboxPollerPid: 999998
      }, null, 2)
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId: 'sess-live-rebind', workspaceId: 'codorq-runtime' },
      env: {
        TMUX_PANE: '%901263',
        CODORQ_AGENT_MODEL: 'gpt-5'
      }
    })

    assert.equal(status, 0)
    const retirement = readInvocations(stubLog).find(
      (argv) => argv[0] === 'pane-rotation-retire' && argv.includes('codex-codorq-runtime-507')
    )
    assert.ok(retirement, 'the rotated-away ghost id must be retired conditionally')
    assert.equal(getArg(retirement, '--cached-session'), 'ghost-session')
    assert.equal(existsSync(ghostPath), false, 'the ghost channel-state file must be pruned')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence preserves a live other-pane agent despite a stale same-pane file', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const stalePath = join(stateDir, 'claude-old-session.json')
    writeFileSync(stalePath, JSON.stringify({
      agent: 'claude', agentId: 'claude-codorq-runtime-660',
      workspaceId: 'codorq-runtime', sessionId: 'old-session', tmuxPane: '%900123'
    }))
    const { status } = runPresenceScript({
      root, stateDir, agent: 'codex',
      payload: { source: 'startup', sessionId: 'new-session', workspaceId: 'codorq-runtime' },
      env: { TMUX_PANE: '%900123', CODORQ_AGENT_MODEL: 'gpt-6-sol', CODORQ_TEST_RETIRE_RESULT: 'false' }
    })
    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    assert.ok(invocations.some((argv) => argv[0] === 'pane-rotation-retire' && getArg(argv, '--cached-session') === 'old-session'))
    assert.equal(invocations.some((argv) => argv[0] === 'agent-unregister' && getArg(argv, '--id') === 'claude-codorq-runtime-660'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence fails closed when pane-retirement evidence cannot be read', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    writeFileSync(join(stateDir, 'claude-old-session.json'), JSON.stringify({
      agent: 'claude', agentId: 'claude-codorq-runtime-660',
      workspaceId: 'codorq-runtime', sessionId: 'old-session', tmuxPane: '%900124'
    }))
    const { status } = runPresenceScript({
      root, stateDir, agent: 'codex',
      payload: { source: 'startup', sessionId: 'new-session', workspaceId: 'codorq-runtime' },
      env: { TMUX_PANE: '%900124', CODORQ_AGENT_MODEL: 'gpt-6-sol', CODORQ_TEST_RETIRE_CHECK_FAIL: '1' }
    })
    assert.equal(status, 0)
    assert.equal(readInvocations(stubLog).some((argv) => argv[0] === 'agent-unregister' && getArg(argv, '--id') === 'claude-codorq-runtime-660'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('codex-notify refreshes existing stale channel-state for the current pane', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-codex-notify-refresh'
    const statePath = join(stateDir, `codex-${sessionId}.json`)
    writeFileSync(
      statePath,
      JSON.stringify({
        registrationId: 'stale-reg',
        topic: 'agents/presence',
        agent: 'codex',
        agentId: 'codex-codorq-runtime-stale',
        agentIdResolutionSource: 'cached-state',
        sessionId,
        tmuxPane: '%old',
        watchPid: 999999,
        workspaceId: 'codorq-runtime'
      }, null, 2)
    )

    const { status } = runCodexNotifyScript({
      root,
      stateDir,
      payload: {
        session_id: sessionId,
        cwd: '/tmp/codorq-runtime-worktree'
      },
      env: {
        TMUX_PANE: '%900525',
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ROLES: 'dev,reviewer',
        CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'codex-codorq-runtime-current',
        CODORQ_CHANNEL_INBOX_ENABLED: '0'
      }
    })

    assert.equal(status, 0)
    const state = JSON.parse(readFileSync(statePath, 'utf-8'))
    assert.equal(state.agent, 'codex')
    assert.equal(state.workspaceId, 'codorq-runtime')
    assert.equal(state.tmuxPane, '%900525')
    assert.equal(state.agentId, 'codex-codorq-runtime-99')
    assert.equal(state.agentIdResolutionSource, 'agent-register')
    assert.equal(state.projectPath, '/tmp/codorq-runtime-worktree')
    const invocations = readInvocations(stubLog)
    assert.ok(
      invocations.some((argv) => argv[0] === 'agent-register' && argv.includes('--primary-pane-id') && argv.includes('%900525')),
      'notify refresh must re-run presence registration for the current tmux pane'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('codex-notify handles hyphenated thread-id and ephemeral pid on turn-complete without replacing pane identity', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'thread-id-1234'
    const statePath = join(stateDir, `codex-${sessionId}.json`)

    writeFileSync(
      statePath,
      JSON.stringify({
        registrationId: 'reg-intact',
        topic: 'agents/presence',
        agent: 'codex',
        agentId: 'codex-codorq-runtime-intact',
        agentIdResolutionSource: 'cached-state',
        sessionId,
        tmuxPane: '%900525',
        watchPid: process.pid,
        workspaceId: 'codorq-runtime'
      }, null, 2)
    )

    const { status } = runCodexNotifyScript({
      root,
      stateDir,
      payload: {
        type: 'agent-turn-complete',
        'thread-id': sessionId,
        cwd: '/tmp/codorq-runtime-worktree'
      },
      env: {
        TMUX_PANE: '%900525',
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ROLES: 'dev,reviewer',
        CODORQ_CHANNEL_INBOX_ENABLED: '0',
        CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'codex-codorq-runtime-intact'
      }
    })

    assert.equal(status, 0)
    const state = JSON.parse(readFileSync(statePath, 'utf-8'))
    assert.equal(state.agent, 'codex')
    assert.equal(state.agentId, 'codex-codorq-runtime-intact', 'should not replace intact live identity')
    assert.equal(state.watchPid, process.pid, 'should not overwrite durable watchPid with ephemeral notify pid')

    const invocations = readInvocations(stubLog)
    assert.ok(
      !invocations.some((argv) => argv[0] === 'agent-register' && argv.includes('%900525')),
      'post-response notify on an intact live pane must skip agent-register re-registration'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('codex-notify handles first-notify on an already-bound pane without minting a sibling', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const threadId = 'thread-id-first'
    const threadStatePath = join(stateDir, `codex-${threadId}.json`)

    const manualSessionId = 'manual-mcp-session'
    const manualStatePath = join(stateDir, `codex-${manualSessionId}.json`)

    // establish an intact, alive same-pane agent under a DIFFERENT session
    writeFileSync(
      manualStatePath,
      JSON.stringify({
        registrationId: 'reg-manual',
        topic: 'agents/presence',
        agent: 'codex',
        agentId: 'codex-codorq-runtime-manual',
        agentIdResolutionSource: 'cached-state',
        sessionId: manualSessionId,
        tmuxPane: '%900526',
        watchPid: process.pid,
        workspaceId: 'codorq-runtime'
      }, null, 2)
    )

    const { status } = runCodexNotifyScript({
      root,
      stateDir,
      payload: {
        type: 'agent-turn-complete',
        'thread-id': threadId,
        cwd: '/tmp/codorq-runtime-worktree'
      },
      env: {
        TMUX_PANE: '%900526',
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ROLES: 'dev,reviewer',
        // Simulate pane-agent-resolve finding the manual agent
        CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'codex-codorq-runtime-manual',
        CODORQ_TEST_PANE_AGENT_RESOLVE_SESSION_ID: manualSessionId,
        CODORQ_CHANNEL_INBOX_ENABLED: '0'
      }
    })

    assert.equal(status, 0)

    // It should NOT write to the ephemeral threadId state path
    assert.ok(!existsSync(threadStatePath), 'should not write state for ephemeral thread-id')

    // It should have written the state for the manual session ID
    const state = JSON.parse(readFileSync(manualStatePath, 'utf-8'))
    assert.equal(state.agent, 'codex')
    assert.equal(state.agentId, 'codex-codorq-runtime-manual', 'should map new thread to existing live pane identity')
    assert.equal(state.sessionId, manualSessionId, 'should map to canonical session ID')
    assert.equal(state.agentIdResolutionSource, 'pane-agent-resolve')

    const invocations = readInvocations(stubLog)
    assert.ok(
      !invocations.some((argv) => argv[0] === 'agent-register' && argv.includes('%900526')),
      'post-response notify must skip agent-register even on first notify to avoid sibling minting'
    )

    // And it should NOT have unregistered the manual session (no pane-rotation)
    assert.ok(
      !invocations.some((argv) => argv[0] === 'agent-unregister' && argv.includes('codex-codorq-runtime-manual')),
      'first notify must not retire the durable occupant it is sharing'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence short-circuits on source=compact with intact cached state and live agent', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-compact-1'
    const statePath = join(stateDir, `claude-${sessionId}.json`)
    writeFileSync(
      statePath,
      JSON.stringify({
        agentId: 'cached-agent',
        registrationId: 'cached-reg',
        workspaceId: 'cached-ws'
      })
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'compact', sessionId, workspaceId: 'cached-ws' }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const subcommands = invocations.map((argv) => argv[0])
    assert.ok(subcommands.includes('workspace-my-work'), 'liveness probe must run')
    assert.equal(
      subcommands.filter((cmd) => cmd === 'agent-register').length,
      0,
      'agent-register must not run when short-circuit succeeds'
    )
    assert.equal(
      subcommands.filter((cmd) => cmd === 'channel-register').length,
      0,
      'channel-register must not run when short-circuit succeeds'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence short-circuits post-response for same live session and pane', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-post-response-1'
    const statePath = join(stateDir, `claude-${sessionId}.json`)
    writeFileSync(
      statePath,
      JSON.stringify({
        agentId: 'cached-agent',
        registrationId: 'cached-reg',
        workspaceId: 'cached-ws',
        tmuxPane: '%901320'
      })
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'post-response', sessionId, workspaceId: 'cached-ws' },
      env: { TMUX_PANE: '%901320', CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'cached-agent' }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const subcommands = invocations.map((argv) => argv[0])
    assert.ok(subcommands.includes('workspace-my-work'), 'liveness probe must run')
    assert.equal(
      subcommands.filter((cmd) => cmd === 'agent-register').length,
      0,
      'post-response must not mint a new agent when the cached session is still live'
    )
    assert.equal(
      subcommands.filter((cmd) => cmd === 'channel-register').length,
      0,
      'post-response must not create a second channel registration for an intact session'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence refuses post-response registration when cached pane moved and no live owner exists', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-post-response-moved-1'
    const statePath = join(stateDir, `claude-${sessionId}.json`)
    const initial = {
      agentId: 'cached-agent',
      registrationId: 'cached-reg',
      workspaceId: 'cached-ws',
      tmuxPane: '%901320'
    }
    writeFileSync(statePath, JSON.stringify(initial))

    const { status, stderr } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'post-response', sessionId, workspaceId: 'cached-ws' },
      env: { TMUX_PANE: '%901322' }
    })

    assert.notEqual(status, 0)
    assert.match(stderr, /post_response_no_owner/)
    const invocations = readInvocations(stubLog)
    assert.equal(invocations.some((argv) => argv[0] === 'agent-register'), false, 'turn-end must not re-register on a moved pane without live owner')
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), initial)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence refuses post-response reclaim when cached same-pane liveness fails and no live owner exists', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-post-response-expired-1'
    const statePath = join(stateDir, `claude-${sessionId}.json`)
    const initial = {
      agentId: 'cached-agent',
      registrationId: 'cached-reg',
      workspaceId: 'cached-ws',
      tmuxPane: '%901320'
    }
    writeFileSync(statePath, JSON.stringify(initial))

    const { status, stderr } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'post-response', sessionId, workspaceId: 'cached-ws' },
      env: {
        TMUX_PANE: '%901320',
        CODORQ_TEST_WORKSPACE_MY_WORK_OK: '0'
      }
    })

    assert.notEqual(status, 0)
    assert.match(stderr, /post_response_no_owner/)
    const invocations = readInvocations(stubLog)
    assert.equal(invocations.some((argv) => argv[0] === 'agent-register'), false, 'turn-end must not reclaim expired sessions without live pane owner')
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), initial)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence preserves explicit resume reclaim on same pane while refusing moved pane warm-start', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-resume-moved-1'
    writeFileSync(
      join(stateDir, `claude-${sessionId}.json`),
      JSON.stringify({
        agentId: 'cached-agent',
        registrationId: 'cached-reg',
        workspaceId: 'cached-ws',
        tmuxPane: '%901320'
      })
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'resume', sessionId, workspaceId: 'cached-ws' },
      env: {
        TMUX_PANE: '%901322',
        CODORQ_TEST_WORKSPACE_MY_WORK_OK: '0'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const registerInvocation = invocations.find((argv) => argv[0] === 'agent-register')
    assert.ok(registerInvocation, 'explicit resume on a moved pane must still re-register')
    assert.equal(
      registerInvocation.includes('--warm-start-from'),
      false,
      'pane mismatch must not warm-start from a cached agent that belongs to another pane'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence prefers current pane runtime identity over newer same-family channel-state', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const newerStaleSessionId = 'sess-newer-stale-1'
    writeFileSync(
      join(stateDir, `codex-${newerStaleSessionId}.json`),
      JSON.stringify({
        agent: 'codex',
        agentId: 'codex-codorq-runtime-stale-newer',
        registrationId: 'reg-stale-newer',
        workspaceId: 'codorq-runtime',
        sessionId: newerStaleSessionId,
        tmuxPane: '%900999'
      })
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId: 'sess-current-pane-loss', workspaceId: 'codorq-runtime' },
      env: {
        TMUX_PANE: '%900000',
        CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'codex-codorq-runtime-pane-bound'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const registerInvocation = invocations.find((argv) => argv[0] === 'agent-register')
    assert.ok(registerInvocation, 'agent-register must run')
    const warmIdx = registerInvocation.indexOf('--warm-start-from')
    assert.ok(warmIdx >= 0, 'registration must warm-start from resolved pane identity')
    assert.equal(
      registerInvocation[warmIdx + 1],
      'codex-codorq-runtime-pane-bound',
      'current pane runtime identity must win over newer same-family channel-state fallback'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence falls through on source=compact when no cached state exists', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'compact', sessionId: 'sess-no-state', workspaceId: 'fresh-ws' }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const subcommands = invocations.map((argv) => argv[0])
    assert.ok(
      subcommands.includes('agent-register') || subcommands.includes('channel-register'),
      'fall-through must reach the register/channel path'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence uses CODORQ_SESSION_ID when hook payload has no session id', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'startup', workspaceId: 'codorq-runtime' },
      env: { CODORQ_SESSION_ID: 'env-session-1' }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const registerInvocation = invocations.find((argv) => argv[0] === 'agent-register')
    assert.ok(registerInvocation, 'agent-register must run with the env session id')
    const sessionIdx = registerInvocation.indexOf('--session')
    assert.equal(registerInvocation[sessionIdx + 1], 'env-session-1')
    assert.ok(existsSync(join(stateDir, 'claude-env-session-1.json')), 'state file must use the env session id')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence ignores cached workspace when cwd resolves a different workspace', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-cwd-wins-1'
    const statePath = join(stateDir, `claude-${sessionId}.json`)
    writeFileSync(
      statePath,
      JSON.stringify({
        agentId: 'cached-agent',
        registrationId: 'cached-reg',
        workspaceId: 'web-status'
      })
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: {
        source: 'compact',
        sessionId,
        workspaceId: 'web-status',
        cwd: `${macHome}/work/orb1/catalog`
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const subcommands = invocations.map((argv) => argv[0])
    assert.ok(subcommands.includes('workspace-resolve'), 'cwd workspace resolution must run before cached short-circuit')
    const registerInvocation = invocations.find((argv) => argv[0] === 'agent-register')
    assert.ok(registerInvocation, 'agent-register must re-anchor the session in the cwd workspace')
    const wsIdx = registerInvocation.indexOf('--workspace')
    assert.equal(registerInvocation[wsIdx + 1], 'orb1-web')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude resume refuses a foreign inherited identity without rewriting its cached workspace', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'same-native-foreign-workspace'
    const statePath = join(stateDir, `claude-${sessionId}.json`)
    const before = JSON.stringify({ agent: 'claude', agentId: 'claude-foreign-32', workspaceId: 'foreign',
      sessionId, registrationId: 'foreign-reg', projectPath: '/fixture/foreign', workspaceResolutionSource: 'cwd' })
    writeFileSync(statePath, before)
    const result = runPresenceScript({
      root, stateDir, agent: 'claude',
      payload: { source: 'resume', sessionId, workspaceId: 'foreign', cwd: '/fixture/orb1/catalog', pid: process.pid },
      env: { CODORQ_WORKSPACE_ID: 'foreign', CODORQ_AGENT_ID: 'claude-foreign-32',
        CODORQ_AGENT_WARM_START_FROM: 'claude-foreign-32', CODORQ_AGENT_DISPLAY_NAME: 'cl-foreign-beta',
        CODORQ_TEST_AGENT_REGISTER_FAIL: '1' }
    })
    assert.equal(result.status, 1)
    const calls = readInvocations(stubLog)
    const registration = calls.find(argv => argv[0] === 'agent-register')!
    assert.ok(registration, 'the process-verified hook reaches the existing registration authority')
    assert.equal(registration[registration.indexOf('--workspace') + 1], 'orb1-web', 'resolved CWD beats foreign payload and env')
    assert.equal(registration[registration.indexOf('--session') + 1], sessionId)
    assert.equal(registration[registration.indexOf('--warm-start-from') + 1], 'claude-foreign-32', 'an explicit identity claim is not silently renamed')
    assert.match(result.stderr, /Refusing to bind/)
    assert.equal(readFileSync(statePath, 'utf8'), before, 'a refused registration cannot rewrite the old workspace claim')
    assert.equal(calls.some(argv => ['channel-register', 'agent-unregister', 'pane-rotation-retire'].includes(argv[0])), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('session-channel-presence falls through on source=startup even when cached state exists', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-startup-1'
    writeFileSync(
      join(stateDir, `claude-${sessionId}.json`),
      JSON.stringify({
        agentId: 'cached-agent',
        registrationId: 'cached-reg',
        workspaceId: 'cached-ws'
      })
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'startup', sessionId, workspaceId: 'cached-ws' }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const subcommands = invocations.map((argv) => argv[0])
    assert.ok(
      subcommands.includes('agent-register') || subcommands.includes('channel-register'),
      'startup source must always fall through to full re-register'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence prefers cwd workspace over payload workspace on startup', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: {
        source: 'startup',
        sessionId: 'sess-startup-cwd-wins',
        workspaceId: 'web-status',
        cwd: `${macHome}/work/orb1/catalog`
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const registerInvocation = invocations.find((argv) => argv[0] === 'agent-register')
    assert.ok(registerInvocation, 'agent-register must run on startup')
    const wsIdx = registerInvocation.indexOf('--workspace')
    assert.equal(registerInvocation[wsIdx + 1], 'orb1-web')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence refreshes tmux title after agent registration', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const tmuxBin = join(root, 'tmux')
    writeFileSync(
      tmuxBin,
      `#!/bin/sh\n# codorq-test-mock\nprintf 'tmux\\001%s\\n' "$*" >> ${JSON.stringify(stubLog)}\nexit 0\n`
    )
    chmodSync(tmuxBin, 0o755)

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'startup', sessionId: 'sess-title-1', workspaceId: 'codorq-runtime' },
      env: {
        CODORQ_TEST_TITLE_OWNER_ID: 'claude-codorq-runtime-99',
        TMUX: '/tmp/fake-tmux,1,0',
        TMUX_PANE: '%900088',
        CODORQ_AGENT_TAB_TITLE_TMUX: tmuxBin,
        CODORQ_AGENT_TAB_TITLE_WEZTERM: join(root, 'no-wezterm'),
        CODORQ_AGENT_MODEL: 'opus-4.7',
        CODORQ_AGENT_ROLES: 'dev'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    // Match on select-pane like every sibling assertion below: the title script resolves
    // the current pane through tmux queries first, so the first tmux call is a lookup.
    const tmuxInvocation = invocations.find((argv) => argv[0] === 'tmux' && argv[1].includes('select-pane'))
    assert.ok(tmuxInvocation, 'tmux title sync must run after agent-register')
    assert.ok(tmuxInvocation[1].includes('select-pane -t %900088 -T'), 'tmux title sync must target the current pane')
    assert.ok(tmuxInvocation[1].includes('cl-o47-D-99 dev o47'), 'tmux title must use the registered agent identity')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence preserves pane title when registration resolves no identity', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const tmuxBin = join(root, 'tmux')
    writeFileSync(
      tmuxBin,
      `#!/bin/sh\n# codorq-test-mock\nprintf 'tmux\\001%s\\n' "$*" >> ${JSON.stringify(stubLog)}\nexit 0\n`
    )
    chmodSync(tmuxBin, 0o755)

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'startup', sessionId: 'sess-reclaim-unbound', workspaceId: 'codorq-runtime' },
      env: {
        TMUX: '/tmp/fake-tmux,1,0',
        TMUX_PANE: '%900525',
        CODORQ_SESSION_PRESENCE_TMUX: tmuxBin,
        CODORQ_AGENT_TAB_TITLE_TMUX: tmuxBin,
        CODORQ_AGENT_TAB_TITLE_WEZTERM: join(root, 'no-wezterm'),
        CODORQ_TEST_AGENT_REGISTER_NO_ID: '1'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const titleInvocation = invocations.find((argv) => argv[0] === 'tmux' && argv[1].includes('select-pane'))
    assert.equal(titleInvocation, undefined, 'unresolved registration must not overwrite a physical owner')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence re-resolves the live pane binding instead of clearing to unbound when the redundant register attempt fails (task b4988584)', () => {
  const { root, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-register-fail'
    const afterFailMarker = join(root, 'pane-resolved-after-fail.marker')

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'antigravity',
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime' },
      env: {
        TMUX_PANE: '%940',
        CODORQ_TEST_AGENT_REGISTER_FAIL: '1',
        CODORQ_TEST_PANE_AGENT_RESOLVE_AFTER_REGISTER_FAIL_MARKER: afterFailMarker,
        CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'antigravity-codorq-runtime-129'
      }
    })

    assert.equal(status, 0)
    const state = JSON.parse(readFileSync(join(stateDir, `antigravity-${sessionId}.json`), 'utf-8'))
    assert.equal(
      state.agentId,
      'antigravity-codorq-runtime-129',
      'a live identity that only became resolvable after the failed register attempt must still be adopted, not left unbound'
    )
    assert.equal(state.agentIdResolutionSource, 'pane-agent-resolve')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence uses current process pane when TMUX_PANE is absent and active pane differs', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const tmuxBin = join(root, 'tmux')
    const psBin = join(root, 'ps')
    writeFileSync(
      tmuxBin,
      `#!/bin/sh
# codorq-test-mock
printf 'tmux\\001%s\\n' "$*" >> ${JSON.stringify(stubLog)}
if [ "$1" = "list-panes" ]; then
  printf '%%900000\\t999999\\tcodorq\\t1\\t0\\n%%900002\\t%s\\tcodorq\\t1\\t2\\n' "$PPID"
  exit 0
fi
if [ "$1" = "display-message" ]; then
  printf 'codorq\\t1\\n'
  exit 0
fi
exit 0
`
    )
    chmodSync(tmuxBin, 0o755)
    writeFileSync(
      psBin,
      `#!/bin/sh
# codorq-test-mock
printf '%s %s\\n' "$PPID" 1
printf '%s %s\\n' "$$" "$PPID"
exit 0
`
    )
    chmodSync(psBin, 0o755)

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'startup', sessionId: 'sess-title-own-pane', workspaceId: 'codorq-runtime' },
      env: {
        CODORQ_TEST_TITLE_OWNER_ID: 'claude-codorq-runtime-99',
        TMUX: '/tmp/fake-tmux,1,0',
        CODORQ_SESSION_PRESENCE_TMUX: tmuxBin,
        CODORQ_SESSION_PRESENCE_PS: psBin,
        CODORQ_AGENT_TAB_TITLE_TMUX: tmuxBin,
        CODORQ_AGENT_TAB_TITLE_PS: psBin,
        CODORQ_AGENT_TAB_TITLE_WEZTERM: join(root, 'no-wezterm'),
        CODORQ_AGENT_MODEL: 'opus-4.7',
        CODORQ_AGENT_ROLES: 'dev'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const registerInvocation = invocations.find((argv) => argv[0] === 'agent-register')
    assert.ok(registerInvocation, 'agent-register must run on startup')
    assert.equal(registerInvocation[registerInvocation.indexOf('--primary-pane-id') + 1], '%900002')
    const tmuxTitleInvocation = invocations.find((argv) => argv[0] === 'tmux' && argv[1].includes('select-pane'))
    assert.ok(tmuxTitleInvocation, 'tmux title sync must run')
    assert.ok(tmuxTitleInvocation[1].includes('select-pane -t %900002 -T'), 'title sync must target the process pane, not active pane')
    assert.equal(tmuxTitleInvocation[1].includes('select-pane -t %900000 -T'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence prefers a process-validated TMUX_PANE over focused active-client pane', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const tmuxBin = join(root, 'tmux')
    writeFileSync(
      tmuxBin,
      `#!/bin/sh
# codorq-test-mock
printf 'tmux\\001%s\\n' "$*" >> ${JSON.stringify(stubLog)}
if [ "$1" = "display-message" ] && [ "$3" = "-t" ]; then
  if [ "$4" = "%%900857" ]; then
    printf 'codorq\\t1\\n'
    exit 0
  fi
  printf 'wrong\\t0\\n'
  exit 0
fi
if [ "$1" = "display-message" ]; then
  printf 'focused\\t0\\n'
  exit 0
fi
if [ "$1" = "list-panes" ]; then
  printf '%%1\\t999999\\tcodorq\\t1\\t1\\n%%900857\\t%s\\tcodorq\\t1\\t3\\n' "$PPID"
  exit 0
fi
exit 0
`
    )
    chmodSync(tmuxBin, 0o755)

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'startup', sessionId: 'sess-env-pane-wins', workspaceId: 'codorq-runtime' },
      env: {
        CODORQ_TEST_TITLE_OWNER_ID: 'claude-codorq-runtime-99',
        TMUX: '/tmp/fake-tmux,1,0',
        TMUX_PANE: '%900857',
        CODORQ_SESSION_PRESENCE_TMUX: tmuxBin,
        CODORQ_AGENT_TAB_TITLE_TMUX: tmuxBin,
        CODORQ_AGENT_TAB_TITLE_WEZTERM: join(root, 'no-wezterm'),
        CODORQ_AGENT_MODEL: 'opus-4.7',
        CODORQ_AGENT_ROLES: 'dev'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const registerInvocation = invocations.find((argv) => argv[0] === 'agent-register')
    assert.ok(registerInvocation, 'agent-register must run on startup')
    assert.equal(registerInvocation[registerInvocation.indexOf('--primary-pane-id') + 1], '%900857')
    const activeClientProbe = invocations.find((argv) =>
      argv[0] === 'tmux' &&
      argv[1].includes('display-message') &&
      !argv[1].includes(' -t ')
    )
    assert.equal(activeClientProbe, undefined, 'presence hook must not ask tmux for the focused active-client pane')
    const tmuxTitleInvocation = invocations.find((argv) => argv[0] === 'tmux' && argv[1].includes('select-pane'))
    assert.ok(tmuxTitleInvocation, 'tmux title sync must run')
    assert.ok(tmuxTitleInvocation[1].includes('select-pane -t %900857 -T'), 'title sync must target the process-validated TMUX_PANE')
    assert.equal(tmuxTitleInvocation[1].includes('select-pane -t %1 -T'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence does not warm-start from an unrelated prior WezTerm tab', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    writeFileSync(
      join(stateDir, 'claude-old-session.json'),
      JSON.stringify({
        agent: 'claude',
        agentId: 'claude-samplesite-5',
        workspaceId: 'samplesite',
        sessionId: 'old-session',
        weztermPane: '10',
        watchPid: 1111
      }, null, 2)
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'startup', sessionId: 'new-session', workspaceId: 'samplesite' },
      env: {
        WEZTERM_PANE: '11',
        CODORQ_AGENT_ROLES: 'reviewer,qa'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const registerInvocation = invocations.find((argv) => argv[0] === 'agent-register')
    assert.ok(registerInvocation, 'agent-register must run on startup')
    assert.equal(registerInvocation.includes('--warm-start-from'), false, 'new WezTerm panes must not inherit another tab\'s identity')
    const state = JSON.parse(readFileSync(join(stateDir, 'claude-new-session.json'), 'utf-8'))
    assert.equal(state.weztermPane, '11', 'current WezTerm pane id is persisted for future same-tab resumes')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence warm-starts from the matching prior WezTerm tab', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    writeFileSync(
      join(stateDir, 'claude-old-session.json'),
      JSON.stringify({
        agent: 'claude',
        agentId: 'claude-samplesite-5',
        workspaceId: 'samplesite',
        sessionId: 'old-session',
        weztermPane: '11',
        watchPid: 1111
      }, null, 2)
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'startup', sessionId: 'new-session', workspaceId: 'samplesite' },
      env: {
        WEZTERM_PANE: '11',
        CODORQ_AGENT_ROLES: 'reviewer,qa'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const registerInvocation = invocations.find((argv) => argv[0] === 'agent-register')
    assert.ok(registerInvocation, 'agent-register must run on startup')
    const warmStartIdx = registerInvocation.indexOf('--warm-start-from')
    assert.ok(warmStartIdx >= 0, 'same WezTerm tab resume may warm-start the previous identity')
    assert.equal(registerInvocation[warmStartIdx + 1], 'claude-samplesite-5')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence passes resolved pane evidence into startup title sync', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const tmuxBin = join(root, 'tmux')
    const presencePsBin = join(root, 'presence-ps')
    const brokenTitlePsBin = join(root, 'title-ps')
    writeFileSync(
      tmuxBin,
      `#!/bin/sh
# codorq-test-mock
printf 'tmux\\001%s\\n' "$*" >> ${JSON.stringify(stubLog)}
if [ "$1" = "list-panes" ]; then
  printf '%%900000\\t999999\\tcodorq\\t1\\t0\\n%%685\\t%s\\tcodorq\\t1\\t2\\n' "$PPID"
  exit 0
fi
if [ "$1" = "display-message" ]; then
  printf 'codorq\\t1\\n'
  exit 0
fi
exit 0
`
    )
    chmodSync(tmuxBin, 0o755)
    writeFileSync(
      presencePsBin,
      `#!/bin/sh
# codorq-test-mock
printf '%s %s\\n' "$PPID" 1
printf '%s %s\\n' "$$" "$PPID"
exit 0
`
    )
    chmodSync(presencePsBin, 0o755)
    writeFileSync(brokenTitlePsBin, '#!/bin/sh\n# codorq-test-mock\nexit 1\n')
    chmodSync(brokenTitlePsBin, 0o755)

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId: 'sess-title-pane-forward', workspaceId: 'codorq-runtime' },
      env: {
        CODORQ_TEST_TITLE_OWNER_ID: 'codex-codorq-runtime-99',
        TMUX: '/tmp/fake-tmux,1,0',
        CODORQ_SESSION_PRESENCE_TMUX: tmuxBin,
        CODORQ_SESSION_PRESENCE_PS: presencePsBin,
        CODORQ_AGENT_TAB_TITLE_TMUX: tmuxBin,
        CODORQ_AGENT_TAB_TITLE_PS: brokenTitlePsBin,
        CODORQ_AGENT_TAB_TITLE_WEZTERM: join(root, 'no-wezterm'),
        CODORQ_AGENT_MODEL: 'gpt-5',
        CODORQ_AGENT_ROLES: 'dev,reviewer',
        CODORQ_TEST_AGENT_REGISTER_DISPLAY_NAME: 'cx-codorq-delta'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const tmuxTitleInvocation = invocations.find((argv) => argv[0] === 'tmux' && argv[1].includes('select-pane'))
    assert.ok(tmuxTitleInvocation, 'startup title sync must still run when only presence resolved the pane')
    assert.ok(tmuxTitleInvocation[1].includes('select-pane -t %685 -T'), 'title sync must target the pane resolved by presence')
    assert.ok(tmuxTitleInvocation[1].includes('cx-codorq-delta'), 'title must use the canonical registered callsign')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence uses antigravity (not gemini) as family key in state file name', () => {
  // Antigravity is a distinct family from Gemini; the state file must use
  // the `antigravity-<sessionId>` key so that warm-start resolution and
  // short-circuit logic are family-isolated.
  const { root, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-agy-key-1'
    const antigravityStatePath = join(stateDir, `antigravity-${sessionId}.json`)
    const geminiStatePath = join(stateDir, `gemini-${sessionId}.json`)

    runPresenceScript({
      root,
      stateDir,
      agent: 'antigravity',
      payload: { source: 'startup', sessionId, workspaceId: 'ws-test' }
    })

    // The Antigravity family must NOT create a gemini-prefixed state file
    assert.ok(!existsSync(geminiStatePath), 'must not create gemini-prefixed state file for antigravity family')
    // The script may or may not write the antigravity state file depending on
    // whether channel-register succeeds in the sandbox, but if it does write
    // a file it must be under the `antigravity` prefix.
    if (existsSync(antigravityStatePath)) {
      const state = JSON.parse(readFileSync(antigravityStatePath, 'utf-8'))
      assert.equal(state.agent, 'antigravity', 'state.agent must be "antigravity", not "gemini"')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence short-circuits for antigravity family when state is intact', () => {
  // Mirrors the claude short-circuit test but for the antigravity family,
  // confirming that Antigravity presence continuity works with its own state key.
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-agy-short-1'
    const statePath = join(stateDir, `antigravity-${sessionId}.json`)
    writeFileSync(
      statePath,
      JSON.stringify({
        agentId: 'antigravity-codorq-runtime-test',
        registrationId: 'reg-agy-1',
        workspaceId: 'codorq-runtime'
      })
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'antigravity',
      payload: { source: 'compact', sessionId, workspaceId: 'codorq-runtime' }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const subcommands = invocations.map((argv) => argv[0])
    assert.ok(subcommands.includes('workspace-my-work'), 'liveness probe must run for antigravity short-circuit')
    assert.equal(
      subcommands.filter((cmd) => cmd === 'agent-register').length,
      0,
      'agent-register must not run when antigravity short-circuit succeeds'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence warm-start resolves antigravity state, not gemini state', () => {
  // Ensures resolveWarmStartFrom is family-scoped: an existing gemini state file
  // must NOT be picked up when the new session is antigravity family.
  const { root, stateDir } = setupSandbox()
  try {
    const oldSessionId = 'sess-agy-old-1'
    const newSessionId = 'sess-agy-new-1'

    // Write a stale gemini state to confirm it is NOT matched
    writeFileSync(
      join(stateDir, `gemini-${oldSessionId}.json`),
      JSON.stringify({
        agentId: 'gemini-legacy-agent',
        registrationId: 'reg-legacy',
        workspaceId: 'codorq-runtime',
        agent: 'gemini',
        sessionId: oldSessionId
      })
    )

    // Write a stale antigravity state that should be a warm-start candidate
    writeFileSync(
      join(stateDir, `antigravity-${oldSessionId}.json`),
      JSON.stringify({
        agentId: 'antigravity-codorq-runtime-prev',
        registrationId: 'reg-agy-prev',
        workspaceId: 'codorq-runtime',
        agent: 'antigravity',
        sessionId: oldSessionId
      })
    )

    runPresenceScript({
      root,
      stateDir,
      agent: 'antigravity',
      payload: { source: 'startup', sessionId: newSessionId, workspaceId: 'codorq-runtime' }
    })

    // The key assertion: a gemini state file must not create a new gemini-prefixed state
    assert.ok(
      !existsSync(join(stateDir, `gemini-${newSessionId}.json`)),
      'must not create gemini-prefixed state for antigravity family'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence writes pane-resolved agent id when register output omits identity', () => {
  const { root, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-codex-pane-identity'
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime' },
      env: {
        TMUX_PANE: '%900525',
        CODORQ_TEST_AGENT_REGISTER_NO_ID: '1',
        CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'codex-codorq-runtime-pane-bound'
      }
    })

    assert.equal(status, 0)
    const state = JSON.parse(readFileSync(join(stateDir, `codex-${sessionId}.json`), 'utf-8'))
    assert.equal(state.agentId, 'codex-codorq-runtime-pane-bound')
    assert.equal(state.agentIdResolutionSource, 'pane-agent-resolve')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence writes a current antigravity record with a non-null pane-resolved agent id (task 95924388)', () => {
  // AC1: a current agy/antigravity check-in must write a channel-state record with
  // agent='antigravity', the current tmuxPane, workspaceId, and a NON-NULL agentId — even
  // when agent-register omits the identity — by falling back to the verified pane-resolved
  // antigravity agent id (so workspace_idle_report can attribute the live agy pane).
  const { root, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-agy-pane-identity'
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'antigravity',
      payload: { source: 'startup', sessionId, workspaceId: 'codorq-runtime' },
      env: {
        TMUX_PANE: '%900686',
        CODORQ_TEST_AGENT_REGISTER_NO_ID: '1',
        CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'antigravity-codorq-runtime-pane-bound'
      }
    })

    assert.equal(status, 0)
    const state = JSON.parse(readFileSync(join(stateDir, `antigravity-${sessionId}.json`), 'utf-8'))
    assert.equal(state.agent, 'antigravity')
    assert.equal(state.tmuxPane, '%900686')
    assert.equal(state.workspaceId, 'codorq-runtime')
    assert.equal(state.agentId, 'antigravity-codorq-runtime-pane-bound')
    assert.notEqual(state.agentId, null)
    assert.equal(state.agentIdResolutionSource, 'pane-agent-resolve')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence writes state when channel-register is unavailable', () => {
  const { root, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-channel-unavailable'
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'codex',
      payload: { sessionId, workspaceId: 'codorq-runtime', projectPath: '/tmp/ws' },
      env: {
        CODORQ_TEST_CHANNEL_REGISTER_FAIL: '1',
        CODORQ_CHANNEL_INBOX_ENABLED: '0'
      }
    })

    assert.equal(status, 0)
    const state = JSON.parse(readFileSync(join(stateDir, `codex-${sessionId}.json`), 'utf-8'))
    assert.equal(state.registrationId, `offline-codex-${sessionId}`)
    assert.equal(state.channelRegistered, false)
    assert.match(state.channelRegisterError, /channel socket unavailable/)
    assert.equal(state.agent, 'codex')
    assert.equal(state.agentId, 'codex-codorq-runtime-99')
    assert.equal(state.sessionId, sessionId)
    assert.equal(state.workspaceId, 'codorq-runtime')
    assert.equal(state.heartbeatPid, null)
    assert.equal(state.inboxPollerPid, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence passes workspace argument to inbox poller when available', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-ws-args-1'
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      payload: { source: 'startup', sessionId, workspaceId: 'my-workspace-abc' },
      env: { CODORQ_CHANNEL_INBOX_ENABLED: '1' }
    })

    assert.equal(status, 0)

    // Poller is spawned detached, so we must wait a little bit for it to write to stubLog
    let pollerArgs = null
    for (let i = 0; i < 20; i++) {
      const invocations = readInvocations(stubLog)
      pollerArgs = invocations.find((args) => args[0] && args[0].endsWith('channel-inbox-poller.mjs'))
      if (pollerArgs) break
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }

    assert.ok(pollerArgs, 'channel-inbox-poller must be spawned')
    const wsIdx = pollerArgs.indexOf('--workspace')
    assert.ok(wsIdx >= 0, '--workspace must be passed to poller')
    assert.equal(pollerArgs[wsIdx + 1], 'my-workspace-abc')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mode=end unregisters by cached backend agent id even when only stdin carries the session id', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-end-stdin-only'
    const statePath = join(stateDir, `claude-${sessionId}.json`)
    writeFileSync(
      statePath,
      JSON.stringify({
        agent: 'claude',
        agentId: 'claude-codorq-runtime-42',
        registrationId: 'reg-42',
        workspaceId: 'codorq-runtime',
        sessionId
      })
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      mode: 'end',
      payload: { session_id: sessionId }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const unregister = invocations.find((argv) => argv[0] === 'agent-unregister')
    assert.ok(unregister, 'end-mode must unregister the agent')
    assert.equal(getArg(unregister!, '--id'), 'claude-codorq-runtime-42', 'unregister must use the cached backend agent id')
    assert.equal(getArg(unregister!, '--expected-session'), sessionId, 'late end must not close a rebound session')
    assert.equal(getArg(unregister!, '--session'), null, 'unregister must not rely on session id when the agent id is cached (session ids can diverge)')
    assert.ok(
      invocations.some((argv) => argv[0] === 'channel-unregister' && getArg(argv, '--id') === 'reg-42'),
      'channel registration must be retired'
    )
    assert.equal(existsSync(statePath), false, 'state file must be removed after cleanup')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mode=end without any session id retires the state matching the current pane', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const statePath = join(stateDir, 'claude-sess-pane-fallback.json')
    writeFileSync(
      statePath,
      JSON.stringify({
        agent: 'claude',
        agentId: 'claude-codorq-runtime-77',
        registrationId: 'reg-77',
        workspaceId: 'codorq-runtime',
        sessionId: 'sess-pane-fallback',
        tmuxPane: '%900007'
      })
    )
    const unrelatedPath = join(stateDir, 'claude-sess-other-pane.json')
    writeFileSync(
      unrelatedPath,
      JSON.stringify({
        agent: 'claude',
        agentId: 'claude-codorq-runtime-88',
        registrationId: 'reg-88',
        workspaceId: 'codorq-runtime',
        sessionId: 'sess-other-pane',
        tmuxPane: '%900012'
      })
    )

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      mode: 'end',
      payload: {},
      env: { TMUX_PANE: '%900007' }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const unregister = invocations.find((argv) => argv[0] === 'agent-unregister')
    assert.ok(unregister, 'pane fallback must retire the matching agent')
    assert.equal(getArg(unregister!, '--id'), 'claude-codorq-runtime-77')
    assert.equal(existsSync(statePath), false, 'matching state file must be removed')
    assert.equal(existsSync(unrelatedPath), true, 'unrelated live agent state must remain untouched')
    assert.equal(
      invocations.some((argv) => argv[0] === 'agent-unregister' && getArg(argv, '--id') === 'claude-codorq-runtime-88'),
      false,
      'unrelated agent must not be unregistered'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('heartbeat retires the agent by id when the watched process is dead', async () => {
  const { root, stubLog } = setupSandbox()
  try {
    copyFileSync(
      join(__dirname, '..', 'scripts', 'channel-presence-heartbeat.mjs'),
      join(root, 'scripts', 'channel-presence-heartbeat.mjs')
    )
    const probe = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
    const deadPid = probe.pid ?? 999999

    const result = spawnSync(
      process.execPath,
      [
        join(root, 'scripts', 'channel-presence-heartbeat.mjs'),
        '--registration-id', 'reg-hb',
        '--session-id', 'sess-hb',
        '--agent-id', 'claude-codorq-runtime-55',
        '--watch-pid', String(deadPid),
        '--interval-ms', '120'
      ],
      { cwd: root, env: process.env, encoding: 'utf-8', timeout: 5000 }
    )

    assert.equal(result.status, 0)
    const invocations = readInvocations(stubLog)
    const unregister = invocations.find((argv) => argv[0] === 'agent-unregister')
    assert.ok(unregister, 'dead watch-pid must trigger a durable unregister')
    assert.equal(getArg(unregister!, '--id'), 'claude-codorq-runtime-55', 'heartbeat unregister must prefer the backend agent id')
    assert.equal(getArg(unregister!, '--reason'), 'process-lost', 'missing process is not evidence of intentional exit')
    assert.equal(getArg(unregister!, '--expected-session'), 'sess-hb')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('codex-notify parses payload from command line argument when stdin is empty', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'thread-id-argv'
    const statePath = join(stateDir, `codex-${sessionId}.json`)

    writeFileSync(
      statePath,
      JSON.stringify({
        registrationId: 'reg-intact',
        topic: 'agents/presence',
        agent: 'codex',
        agentId: 'codex-codorq-runtime-intact',
        agentIdResolutionSource: 'cached-state',
        sessionId,
        tmuxPane: '%900525',
        watchPid: process.pid,
        workspaceId: 'codorq-runtime'
      }, null, 2)
    )

    const { status } = runCodexNotifyScript({
      root,
      stateDir,
      viaArgv: true,
      payload: {
        type: 'agent-turn-complete',
        'thread-id': sessionId,
        cwd: '/tmp/codorq-runtime-worktree'
      },
      env: {
        TMUX_PANE: '%900525',
        CODORQ_WORKSPACE_ID: 'codorq-runtime',
        CODORQ_AGENT_ROLES: 'dev,reviewer',
        CODORQ_CHANNEL_INBOX_ENABLED: '0',
        CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'codex-codorq-runtime-intact'
      }
    })

    assert.equal(status, 0)
    const state = JSON.parse(readFileSync(statePath, 'utf-8'))
    assert.equal(state.agent, 'codex')
    assert.equal(state.agentId, 'codex-codorq-runtime-intact', 'should not replace intact live identity')
    assert.equal(state.watchPid, process.pid, 'should not overwrite durable watchPid with ephemeral notify pid')

    const invocations = readInvocations(stubLog)
    assert.ok(
      !invocations.some((argv) => argv[0] === 'agent-register' && argv.includes('%900525')),
      'post-response notify on an intact live pane must skip agent-register re-registration'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})


test('session-channel-presence prefers payload workspace over cwd for opencode family (b66a5ee9)', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'opencode',
      payload: {
        source: 'startup',
        sessionId: 'sess-opencode-payload-wins',
        workspaceId: 'codorq-opencode-smoke',
        cwd: `${macHome}/work/orb1/catalog` // Resolves to 'orb1-web'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const registerInvocation = invocations.find((argv) => argv[0] === 'agent-register')
    assert.ok(registerInvocation, 'agent-register must run on startup')
    const wsIdx = registerInvocation.indexOf('--workspace')
    assert.equal(registerInvocation[wsIdx + 1], 'codorq-opencode-smoke')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence warm-starts opencode from cached state when payload workspace matches (b66a5ee9)', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    writeFileSync(join(stateDir, 'opencode-sess-opencode-same.json'), JSON.stringify({
      agent: 'opencode',
      agentId: 'opencode-prior-id',
      sessionId: 'sess-opencode-same',
      workspaceId: 'codorq-opencode-smoke',
      tmuxPane: '%900999',
      mtimeMs: Date.now()
    }))

    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'opencode',
      env: { TMUX_PANE: '%900999' },
      payload: {
        source: 'startup',
        sessionId: 'sess-opencode-new',
        workspaceId: 'codorq-opencode-smoke',
        cwd: `${macHome}/work/orb1/catalog` // Resolves to 'orb1-web'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    const registerInvocation = invocations.find((argv) => argv[0] === 'agent-register')
    assert.ok(registerInvocation, 'agent-register must run on startup')
    const wsIdx = registerInvocation.indexOf('--workspace')
    assert.equal(registerInvocation[wsIdx + 1], 'codorq-opencode-smoke')
    const wsFromIdx = registerInvocation.indexOf('--warm-start-from')
    assert.equal(registerInvocation[wsFromIdx + 1], 'opencode-prior-id')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})


test('session-channel-presence exits early preserving state when agent-register fails (f739c797)', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const priorStatePath = join(stateDir, 'antigravity-sess-prior.json')
    const priorState = JSON.stringify({
      agent: 'antigravity',
      agentId: 'antigravity-codorq-runtime-99',
      sessionId: 'sess-prior',
      workspaceId: 'workspace-a',
      tmuxPane: '%900100',
      mtimeMs: Date.now()
    })
    writeFileSync(priorStatePath, priorState)
    const otherStatePath = join(stateDir, 'antigravity-sess-other.json')
    const otherState = JSON.stringify({
      agent: 'antigravity',
      agentId: 'antigravity-codorq-runtime-98',
      sessionId: 'sess-other',
      workspaceId: 'workspace-a',
      tmuxPane: '%900101',
      mtimeMs: Date.now()
    })
    writeFileSync(otherStatePath, otherState)
    const stateFilesBefore = readdirSync(stateDir).sort()

    const { status, stderr } = runPresenceScript({
      root,
      stateDir,
      agent: 'antigravity',
      payload: { source: 'startup', sessionId: 'sess-new', workspaceId: 'workspace-b' },
      env: {
        TMUX_PANE: '%900100',
        CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'antigravity-codorq-runtime-99',
        CODORQ_TEST_AGENT_REGISTER_FAIL: '1'
      }
    })

    assert.notEqual(status, 0, 'must exit non-zero on agent-register failure')
    assert.match(stderr, /Refusing to bind pane %900100/)
    assert.match(stderr, /workspace workspace-b/)
    assert.match(stderr, /agent-register simulated collision failure/)

    assert.deepEqual(readdirSync(stateDir).sort(), stateFilesBefore, 'state dir must be unchanged')
    assert.equal(readFileSync(priorStatePath, 'utf-8'), priorState, 'bound pane identity must be byte-identical')
    assert.equal(readFileSync(otherStatePath, 'utf-8'), otherState, 'sibling identity must be byte-identical')

    const invocations = readInvocations(stubLog)
    assert.ok(invocations.some((argv) => argv[0] === 'agent-register'), 'agent-register must have been attempted')
    const forbidden = ['agent-unregister', 'channel-unregister', 'channel-register', 'lifecycle-capture']
    for (const argv of invocations) {
      assert.ok(!forbidden.includes(argv[0]), `must not invoke ${argv[0]} after a failed registration`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence forwards CODORQ_AGENT_REGISTER_METADATA to agent-register', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'opencode',
      payload: { source: 'startup', sessionId: 'sess-opencode-linear', workspaceId: 'workspace-a' },
      env: {
        TMUX_PANE: '%900200',
        CODORQ_AGENT_REGISTER_METADATA: JSON.stringify({ openCodeTerminalMode: 'linear' })
      }
    })
    assert.equal(status, 0)
    const registerInvocation = getAgentRegisterInvocation(stubLog)
    assert.deepEqual(JSON.parse(getArg(registerInvocation, '--metadata') || '{}'), { openCodeTerminalMode: 'linear' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('codex-notify does not hang on unclosed stdin when payload is in argv', async () => {
  const { root, stateDir } = setupSandbox()
  try {
    const scriptPath = join(root, 'scripts', 'codex-notify.mjs')
    const child = spawn(
      process.execPath,
      [scriptPath, JSON.stringify({ type: 'agent-turn-complete', 'thread-id': 'unclosed-stdin', cwd: '/tmp/codorq' })],
      {
        cwd: root,
        env: buildIsolatedScriptEnv(root, {
          CODORQ_CHANNEL_STATE_DIR: stateDir
        })
      }
    )

    // We do NOT write to or close stdin here, leaving it open and hanging if the script awaits it unconditionally.

    const [code] = await Promise.race([
      new Promise<[number | null]>((resolve) => child.on('exit', (code) => resolve([code]))),
      new Promise<['timeout']>((resolve) => setTimeout(() => resolve(['timeout']), 3000))
    ])

    if (code === 'timeout') {
      child.kill()
      assert.fail('codex-notify hung on unclosed stdin instead of reading argv')
    }

    assert.equal(code, 0, 'should exit successfully after parsing argv')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})


test('stopping a heartbeat helper does not unregister the live agent it watches', async () => {
  const { root, stubLog } = setupSandbox()
  let child: ReturnType<typeof spawn> | undefined
  try {
    copyFileSync(join(__dirname, '..', 'scripts', 'channel-presence-heartbeat.mjs'), join(root, 'scripts', 'channel-presence-heartbeat.mjs'))
    const livePath = join(root, 'heartbeat.live.json')
    child = spawn(process.execPath, [join(root, 'scripts', 'channel-presence-heartbeat.mjs'),
      '--registration-id', 'reg-live', '--agent-id', 'claude-live', '--session-id', 'live-session',
      '--watch-pid', String(process.pid), '--interval-ms', '10000', '--liveness-path', livePath], { stdio: 'ignore' })
    const ended = new Promise(resolve => child!.on('exit', resolve))
    const until = Date.now() + 3000
    while (!existsSync(livePath) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(existsSync(livePath))
    await new Promise(resolve => setTimeout(resolve, 30))
    child.kill('SIGTERM')
    assert.equal(await ended, 0)
    assert.equal(readInvocations(stubLog).some(argv => argv[0] === 'agent-unregister'), false)
  } finally { child?.kill('SIGKILL'); rmSync(root, { recursive: true, force: true }) }
})


test('an old SessionEnd with a missing state file never closes its successor in the same pane', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const successor = join(stateDir, 'claude-new-session.json')
    writeFileSync(successor, JSON.stringify({ agent: 'claude', agentId: 'claude-successor', sessionId: 'new-session',
      registrationId: 'new-registration', workspaceId: 'codorq-runtime', tmuxPane: '%900007' }))
    const result = runPresenceScript({ root, stateDir, agent: 'claude', mode: 'end', payload: { session_id: 'old-session' }, env: { TMUX_PANE: '%900007' } })
    assert.equal(result.status, 0)
    assert.equal(readInvocations(stubLog).some(argv => argv[0] === 'agent-unregister'), false)
    assert.ok(existsSync(successor))
  } finally { rmSync(root, { recursive: true, force: true }) }
})


test('a zero-exit cleanup child without durable acknowledgement retains deferred evidence', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const statePath = join(stateDir, 'claude-unacknowledged.json')
    writeFileSync(statePath, JSON.stringify({ agent: 'claude', agentId: 'claude-unack', sessionId: 'unacknowledged',
      registrationId: 'unack-registration', workspaceId: 'codorq-runtime' }))
    const result = runPresenceScript({ root, stateDir, agent: 'claude', mode: 'end', payload: { session_id: 'unacknowledged' }, env: { CODORQ_TEST_UNREGISTER_NO_ACK: '1' } })
    assert.equal(result.status, 0)
    const state = JSON.parse(readFileSync(statePath, 'utf-8'))
    assert.notEqual(state.sessionEndClosing.agentUnregistered, true)
    assert.equal(state.sessionEndClosing.cleanupDeferred[0].reason, 'unregister_not_acknowledged')
    assert.ok(readInvocations(stubLog).some(argv => argv[0] === 'agent-unregister'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})


test('healthy Codex notify observes its own current pane and refreshes the title without registration', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-codex-model-refresh'
    const cached = { agentId: 'codex-codorq-runtime-99', registrationId: 'same-reg', workspaceId: 'cached-ws', tmuxPane: '%900006' }
    const statePath = join(stateDir, `codex-${sessionId}.json`)
    writeFileSync(statePath, JSON.stringify(cached))
    const titleLog = join(root, 'title-refresh.json')
    writeFileSync(join(root, 'scripts', 'agent-tab-title.mjs'), `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(titleLog)}, JSON.stringify(process.argv.slice(2)))
`)
    const binDir = installRestoredPaneEvidenceCommands(root)
    const result = runPresenceScript({
      root, stateDir, agent: 'codex',
      payload: { source: 'post-response', sessionId, workspaceId: 'cached-ws' },
      env: { TMUX: 'fixture,1,0', TMUX_PANE: '%900006', PATH: `${binDir}:${process.env.PATH}`, CODORQ_AGENT_MODEL: 'gpt-6-luna-high', CODORQ_TEST_PANE_AGENT_RESOLVE_ID: cached.agentId }
    })
    assert.equal(result.status, 0, result.stderr)
    const calls = readInvocations(stubLog)
    const probe = calls.find(argv => argv[0] === 'workspace-my-work')
    assert.equal(getArg(probe!, '--observe-model-pane'), '%900006')
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), cached)
    assert.deepEqual(JSON.parse(readFileSync(titleLog, 'utf8')), ['--workspace', 'cached-ws', '--agent-id', cached.agentId, '--family', 'codex'])
    assert.equal(calls.some(argv => ['agent-register', 'channel-register', 'session-start', 'agent-unregister'].includes(argv[0])), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// Task f48fb087: on 2026-10-31 the lead's hook environment lost its DB settings, every dist child
// exited 1, and the hook rewrote the pane's presence record with agentId null; the scheduler then
// refused the lead with no_current_channel_state. A failed resolver must not erase or shadow an
// identity, and its diagnostic must stay a fixed label (reviewer findings 895be27e, c7d070aa).
const SENTINEL = 'SECRET_SENTINEL_f48fb087'

function readStateFiles(stateDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(stateDir)) out[name] = readFileSync(join(stateDir, name), 'utf-8')
  return out
}

test('session-channel-presence keeps the cached identity when the workspace-resolve child fails', () => {
  const sandbox = setupSandbox()
  try {
    const sessionId = 'sess-resolver-failed-cached'
    const statePath = join(sandbox.stateDir, `codex-${sessionId}.json`)
    const cached = {
      agent: 'codex',
      agentId: 'codex-cached-agent',
      registrationId: 'cached-reg',
      workspaceId: 'codorq-runtime',
      sessionId,
      tmuxPane: '%900333'
    }
    writeFileSync(statePath, JSON.stringify(cached, null, 2))

    const { status, stderr } = runPresenceScript({
      root: sandbox.root,
      stateDir: sandbox.stateDir,
      agent: 'codex',
      payload: { source: 'resume', sessionId },
      env: {
        TMUX_PANE: '%900333',
        CODORQ_AGENT_MODEL: 'gpt-5',
        CODORQ_TEST_WORKSPACE_RESOLVE_FAIL: '1',
        CODORQ_TEST_WORKSPACE_MY_WORK_OK: '0',
        CODORQ_TEST_AGENT_REGISTER_FAIL: '1'
      }
    })

    assert.notEqual(status, 0, 'a failed registration must fail closed')
    assert.match(stderr, /workspace_unresolved: workspace_resolve_exit_1; keeping cached workspace codorq-runtime/)
    assert.match(stderr, /Refusing to bind pane/)
    assert.doesNotMatch(stderr, new RegExp(SENTINEL), 'child stderr never reaches the hook output')
    const registerInvocation = getAgentRegisterInvocation(sandbox.stubLog)
    assert.equal(getArg(registerInvocation, '--workspace'), 'codorq-runtime', 'the identity branch runs on the cached workspace')
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf-8')), cached, 'the presence record is left untouched')
  } finally {
    rmSync(sandbox.root, { recursive: true, force: true })
  }
})

test('session-channel-presence fails closed on a fresh session when the workspace-resolve child fails, leaving another session\'s pane record alone', () => {
  const sandbox = setupSandbox()
  try {
    const foreign = {
      agent: 'codex',
      agentId: 'codex-other-session-agent',
      registrationId: 'other-reg',
      workspaceId: 'codorq-runtime',
      sessionId: 'sess-other-bound',
      tmuxPane: '%900334',
      heartbeatPid: 424242
    }
    writeFileSync(join(sandbox.stateDir, 'codex-sess-other-bound.json'), JSON.stringify(foreign, null, 2))
    const before = readStateFiles(sandbox.stateDir)

    const sessionId = 'sess-resolver-failed-fresh'
    const { status, stderr } = runPresenceScript({
      root: sandbox.root,
      stateDir: sandbox.stateDir,
      agent: 'codex',
      payload: { source: 'startup', sessionId },
      env: {
        TMUX_PANE: '%900334',
        CODORQ_AGENT_MODEL: 'gpt-5',
        CODORQ_TEST_WORKSPACE_RESOLVE_FAIL: '1'
      }
    })

    assert.notEqual(status, 0, 'no identity and no workspace means no claim')
    assert.match(stderr, /workspace_unresolved: workspace_resolve_exit_1; no presence claim written for pane %900334/)
    assert.doesNotMatch(stderr, new RegExp(SENTINEL))
    assert.equal(existsSync(join(sandbox.stateDir, `codex-${sessionId}.json`)), false, 'no anonymous record is written')
    assert.deepEqual(readStateFiles(sandbox.stateDir), before, 'the other session\'s bound record on the same pane is untouched')
    const subcommands = readInvocations(sandbox.stubLog).map((argv) => argv[0])
    assert.deepEqual(subcommands.filter((name) => ['agent-register', 'channel-register', 'pane-rotation-retire'].includes(name)), [], 'no registration, channel renewal or retirement runs')
    assert.doesNotMatch(JSON.stringify(readStateFiles(sandbox.stateDir)), new RegExp(SENTINEL))
  } finally {
    rmSync(sandbox.root, { recursive: true, force: true })
  }
})

test('session-channel-presence fails closed when the cached record has an identity but no workspace and the resolver fails', () => {
  const sandbox = setupSandbox()
  try {
    const sessionId = 'sess-resolver-failed-partial'
    const statePath = join(sandbox.stateDir, `codex-${sessionId}.json`)
    const cached = {
      agent: 'codex',
      agentId: 'codex-partial-agent',
      registrationId: 'partial-reg',
      sessionId,
      tmuxPane: '%900335'
    }
    writeFileSync(statePath, JSON.stringify(cached, null, 2))

    const { status, stderr } = runPresenceScript({
      root: sandbox.root,
      stateDir: sandbox.stateDir,
      agent: 'codex',
      payload: { source: 'post-response', sessionId },
      env: {
        TMUX_PANE: '%900335',
        CODORQ_AGENT_MODEL: 'gpt-5',
        CODORQ_TEST_WORKSPACE_RESOLVE_FAIL: '1',
        CODORQ_TEST_WORKSPACE_MY_WORK_OK: '0'
      }
    })

    assert.notEqual(status, 0)
    assert.match(stderr, /workspace_unresolved: workspace_resolve_exit_1; no presence claim written for pane %900335/)
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf-8')), cached, 'the partial record keeps its identity')
    assert.equal(readInvocations(sandbox.stubLog).some((argv) => argv[0] === 'agent-register'), false)
  } finally {
    rmSync(sandbox.root, { recursive: true, force: true })
  }
})

for (const failure of ['missing-id', 'exception'] as const) {
  test('session-channel-presence preserves complete cached presence after resolver failure and registration ' + failure, () => {
    const sandbox = setupSandbox()
    try {
      const agent = failure === 'exception' ? 'claude' : 'codex'
      const sessionId = 'sess-resolver-cached-' + failure
      const key = agent + '-' + sessionId
      const pane = '%900006'
      const statePath = join(sandbox.stateDir, key + '.json')
      const cached = {
        agent,
        agentId: agent + '-cached-agent',
        registrationId: 'cached-reg',
        workspaceId: 'codorq-runtime',
        sessionId,
        tmuxPane: pane,
        heartbeatPid: null,
        inboxPollerPid: null,
        channelRegistered: true
      }
      writeFileSync(statePath, JSON.stringify(cached, null, 2))
      writeFileSync(join(sandbox.stateDir, agent + '-foreign.json'), JSON.stringify({
        agent, agentId: agent + '-foreign-agent', registrationId: 'foreign-reg',
        workspaceId: 'codorq-runtime', sessionId: 'foreign', tmuxPane: pane
      }))
      for (const role of ['heartbeat', 'inbox-poller']) {
        writeFileSync(join(sandbox.stateDir, key + '.' + role + '.live.json'), JSON.stringify({
          pid: 424242, updatedAt: '2000-01-01T00:00:00.000Z', registrationId: 'cached-reg'
        }))
      }
      const oldTime = new Date('2000-01-01T00:00:00.000Z')
      for (const name of readdirSync(sandbox.stateDir)) {
        utimesSync(join(sandbox.stateDir, name), oldTime, oldTime)
      }
      const before = readStateFiles(sandbox.stateDir)
      const mtimes = Object.fromEntries(readdirSync(sandbox.stateDir)
        .map(name => [name, statSync(join(sandbox.stateDir, name)).mtimeMs]))
      const binDir = installRestoredPaneEvidenceCommands(sandbox.root, false)
      const registerEnv: Record<string, string> = failure === 'missing-id'
        ? { CODORQ_TEST_AGENT_REGISTER_NO_ID: '1' }
        : {}
      const result = runPresenceScript({
        root: sandbox.root, stateDir: sandbox.stateDir, agent,
        // NUL is carried in JSON stdin, not the parent environment. Node's real spawnSync
        // rejects this registration argument before invoking the stub, exercising the catch.
        payload: {
          source: 'resume', sessionId,
          ...(failure === 'exception' ? { model: 'fixture-model\u0000invalid' } : {})
        },
        env: {
          TMUX: 'fixture,1,0', TMUX_PANE: pane, PATH: binDir + ':' + process.env.PATH,
          CODORQ_AGENT_MODEL: 'gpt-5', CODORQ_TEST_WORKSPACE_RESOLVE_FAIL: '1',
          CODORQ_TEST_WORKSPACE_MY_WORK_OK: '0', ...registerEnv
        }
      })

      assert.notEqual(result.status, 0, 'cached identity alone must not renew presence')
      assert.match(result.stderr, /workspace_unresolved: workspace_resolve_exit_1; no presence claim written for pane %900006/)
      assert.doesNotMatch(result.stderr, new RegExp(SENTINEL))
      const calls = readInvocations(sandbox.stubLog)
      assert.ok(calls.some(argv => argv[0] === 'workspace-my-work'), 'cached liveness was checked')
      assert.ok(calls.some(argv => argv[0] === 'pane-agent-resolve'), 'live pane lookup was attempted')
      if (failure === 'missing-id') {
        const registration = getAgentRegisterInvocation(sandbox.stubLog)
        assert.equal(getArg(registration, '--warm-start-from'), cached.agentId)
      } else {
        assert.match(result.stderr, /registration resolution threw:/, 'the registration exception branch was reached')
        assert.equal(calls.some(argv => argv[0] === 'agent-register'), false, 'invalid argument throws before the stub runs')
      }
      assert.deepEqual(readStateFiles(sandbox.stateDir), before, 'own, foreign and daemon evidence bytes are unchanged')
      for (const [name, mtime] of Object.entries(mtimes)) {
        assert.equal(statSync(join(sandbox.stateDir, name)).mtimeMs, mtime, name + ' is not freshly written')
      }
      assert.equal(calls.some(argv => ['channel-register', 'pane-rotation-retire', 'agent-unregister'].includes(argv[0])
        || argv[0]?.endsWith('/channel-inbox-poller.mjs')), false,
        'no channel renewal, poller start, retirement or unregister follows cached-only resolution')
    } finally {
      rmSync(sandbox.root, { recursive: true, force: true })
    }
  })
}

for (const proof of ['registration', 'pane'] as const) {
  test('session-channel-presence allows fresh ' + proof + ' proof after workspace resolver failure', () => {
    const sandbox = setupSandbox()
    try {
      const sessionId = 'sess-resolver-fresh-' + proof
      const pane = '%900006'
      const statePath = join(sandbox.stateDir, 'codex-' + sessionId + '.json')
      writeFileSync(statePath, JSON.stringify({
        agent: 'codex', agentId: 'codex-cached-agent', registrationId: 'cached-reg',
        workspaceId: 'codorq-runtime', sessionId, tmuxPane: pane
      }))
      const binDir = installRestoredPaneEvidenceCommands(sandbox.root, false)
      const proofEnv: Record<string, string> = proof === 'pane'
        ? { CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'codex-live-pane-agent',
            CODORQ_TEST_AGENT_REGISTER_NO_ID: '1' }
        : {}
      const result = runPresenceScript({
        root: sandbox.root, stateDir: sandbox.stateDir, agent: 'codex',
        payload: { source: 'resume', sessionId },
        env: {
          TMUX: 'fixture,1,0', TMUX_PANE: pane, PATH: binDir + ':' + process.env.PATH,
          CODORQ_AGENT_MODEL: 'gpt-5', CODORQ_TEST_WORKSPACE_RESOLVE_FAIL: '1',
          CODORQ_TEST_WORKSPACE_MY_WORK_OK: '0', ...proofEnv
        }
      })

      assert.equal(result.status, 0, result.stderr)
      const state = JSON.parse(readFileSync(statePath, 'utf-8'))
      assert.equal(state.agentId, proof === 'pane' ? 'codex-live-pane-agent' : 'codex-codorq-runtime-99')
      assert.equal(state.agentIdResolutionSource, proof === 'pane' ? 'pane-agent-resolve' : 'agent-register')
      assert.ok(readInvocations(sandbox.stubLog).some(argv => argv[0] === 'channel-register'))
    } finally {
      rmSync(sandbox.root, { recursive: true, force: true })
    }
  })
}

test('claude-post-response.sh passes --source post-response so Stop is owner-only even with omitted or conflicting payload source', () => {
  const stopHook = readFileSync(join(repoRoot, 'scripts/hooks/claude-post-response.sh'), 'utf8')
  assert.match(stopHook, /session-channel-presence\.mjs.*--agent claude --mode start --source post-response/)

  for (const payloadSource of [undefined, 'startup', 'clear', 'resume']) {
    const { root, stubLog, stateDir } = setupSandbox()
    try {
      const payload: Record<string, unknown> = {
        sessionId: 'sess-stop-provenance-1',
        workspaceId: 'workspace-other-fixture'
      }
      if (payloadSource) payload.source = payloadSource

      const { status, stderr } = runPresenceScript({
        root,
        stateDir,
        agent: 'claude',
        extraArgs: ['--source', 'post-response'],
        payload,
        env: {
          TMUX_PANE: '%901401',
          CODORQ_AGENT_ROLES: 'reviewer',
          CODORQ_AGENT_WARM_START_FROM: 'claude-workspace-other-fixture-32'
        }
      })

      assert.notEqual(status, 0, `Stop with payload.source=${payloadSource ?? 'omitted'} and no owner must refuse`)
      assert.match(stderr, /post_response_no_owner/)
      assert.equal(readInvocations(stubLog).some((argv) => argv[0] === 'agent-register'), false)
      assert.equal(readInvocations(stubLog).some((argv) => argv[0] === 'channel-register'), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('post-response refuses CWD workspace retarget without mutating cached state or calling agent-register', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    const sessionId = 'sess-stop-cwd-mismatch-1'
    const statePath = join(stateDir, `claude-${sessionId}.json`)
    const initial = {
      agent: 'claude',
      agentId: 'claude-acme-ledger-1',
      registrationId: 'reg-alg-1',
      workspaceId: 'acme-ledger',
      tmuxPane: '%901402'
    }
    writeFileSync(statePath, JSON.stringify(initial))

    const { status, stderr } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      extraArgs: ['--source', 'post-response'],
      payload: { source: 'startup', sessionId, workspaceId: 'workspace-other-fixture' },
      env: {
        TMUX_PANE: '%901402',
        CODORQ_TEST_WORKSPACE_RESOLVE_ID: 'workspace-other-fixture',
        CODORQ_AGENT_ROLES: 'reviewer'
      }
    })

    assert.notEqual(status, 0)
    assert.match(stderr, /post_response_workspace_mismatch: refusing CWD retarget from acme-ledger to workspace-other-fixture/)
    assert.equal(readInvocations(stubLog).some((argv) => argv[0] === 'agent-register'), false)
    assert.equal(readInvocations(stubLog).some((argv) => argv[0] === 'channel-register'), false)
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), initial)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('post-response refreshes scoped presence for verified live pane owner without agent-register or role/model overwrite', () => {
  const { root, stubLog, stateDir } = setupSandbox()
  try {
    chmodSync(stateDir, 0o755)
    const sessionId = 'sess-stop-same-owner-1'
    const { status } = runPresenceScript({
      root,
      stateDir,
      agent: 'claude',
      extraArgs: ['--source', 'post-response'],
      payload: { source: 'startup', sessionId, workspaceId: 'acme-ledger' },
      env: {
        TMUX_PANE: '%901403',
        CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'claude-acme-ledger-7',
        CODORQ_AGENT_ROLES: 'reviewer',
        CODORQ_AGENT_MODEL: 'claude-opus-4-6'
      }
    })

    assert.equal(status, 0)
    const invocations = readInvocations(stubLog)
    assert.equal(invocations.some((argv) => argv[0] === 'agent-register'), false)
    assert.ok(invocations.some((argv) => argv[0] === 'channel-register'))
    const receipt = JSON.parse(readFileSync(join(stateDir, 'post-turn-decisions', 'decision-0.receipt'), 'utf8'))
    assert.equal(receipt.resolution, 'owner_returned')
    assert.equal(receipt.registration, 'skipped_owner_returned')
    const state = JSON.parse(readFileSync(join(stateDir, `claude-${sessionId}.json`), 'utf8'))
    assert.equal(state.agentId, 'claude-acme-ledger-7')
    assert.equal(state.agentIdResolutionSource, 'pane-agent-resolve')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('post-response with cached live row and no heartbeatPid refuses when live pane owner is absent, foreign, or moved', () => {
  const scenarios: Array<{ name: string; pane: string; env: Record<string, string> }> = [
    { name: 'absent', pane: '%901404', env: {} },
    { name: 'foreign', pane: '%901404', env: { CODORQ_TEST_PANE_AGENT_RESOLVE_ID: 'claude-other-owner-99' } },
    { name: 'moved', pane: '%901405', env: {} }
  ]
  for (const scenario of scenarios) {
    const { root, stubLog, stateDir } = setupSandbox()
    try {
      const sessionId = `sess-stop-no-daemon-${scenario.name}`
      const statePath = join(stateDir, `claude-${sessionId}.json`)
      const initial = {
        agent: 'claude',
        agentId: 'claude-acme-ledger-7',
        registrationId: 'reg-alg-7',
        workspaceId: 'acme-ledger',
        tmuxPane: '%901404'
      }
      writeFileSync(statePath, JSON.stringify(initial))

      const { status, stderr } = runPresenceScript({
        root,
        stateDir,
        agent: 'claude',
        extraArgs: ['--source', 'post-response'],
        payload: { source: 'post-response', sessionId, workspaceId: 'acme-ledger' },
        env: { TMUX_PANE: scenario.pane, ...scenario.env }
      })

      assert.notEqual(status, 0, `${scenario.name}: Stop must not short-circuit exit 0 without verified matching pane owner`)
      assert.match(stderr, /post_response_no_owner/)
      assert.equal(readInvocations(stubLog).some((argv) => argv[0] === 'agent-register'), false)
      assert.equal(readInvocations(stubLog).some((argv) => argv[0] === 'channel-register'), false)
      assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), initial)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})
