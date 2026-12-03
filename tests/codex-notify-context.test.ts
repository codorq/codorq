import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCodexRolloutUsage, sampleCodexContextUsage } from '../src/core/context-measurement.js'
import { upsertCodexNotifyToml } from '../src/hooks/wiring.js'

const repo = fileURLToPath(new URL('../', import.meta.url))

function runNotify(options: { resetObservation?: object; missing?: boolean; mismatch?: boolean; wrongSource?: boolean; noTokens?: boolean; startup?: boolean; envless?: boolean; daemon?: boolean; wrapper?: boolean; presence?: boolean; roles?: boolean; activeAgent?: boolean; noPane?: boolean; resolver?: 'fail' | 'tls-fail' | 'refused' | 'channel-only'; sessionMismatch?: boolean } = {}, parent = tmpdir()) {
  const root = mkdtempSync(join(parent, 'codorq-notify-context-'))
  try {
    // The CLI stub below uses require; private TMPDIR may sit inside an ESM repository.
    // Keep its module type local while copied .mjs hooks retain their native ESM type.
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }))
    for (const dir of ['scripts', 'dist', 'bin', 'logs', 'codex/sessions/2026/09/30']) mkdirSync(join(root, dir), { recursive: true })
    for (const script of ['codex-notify.mjs', 'context-measurement-heartbeat.mjs']) copyFileSync(join(repo, 'scripts', script), join(root, 'scripts', script))
    cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
    if (options.presence) {
      copyFileSync(join(repo, 'scripts/session-channel-presence.mjs'), join(root, 'scripts/session-channel-presence.mjs'))
      for (const script of ['channel-presence-heartbeat.mjs', 'channel-inbox-poller.mjs']) {
        writeFileSync(join(root, 'scripts', script), 'process.exit(0)\n')
      }
    }
    if (options.daemon) {
      // The shared app-server daemon: live panes exist, but none is an ancestor of the notify
      // process (ps's parent), whose chain ends at the daemon and then launchd.
      writeFileSync(join(root, 'bin/tmux'), '#!/bin/sh\n[ "$1" = list-panes ] && printf \'%%3\\t555\\tmain\\t0\\t0\\n\' && exit 0\nexit 1\n')
      writeFileSync(join(root, 'bin/ps'), [
        '#!/bin/sh',
        'if [ "$2" = "pid=,ppid=,command=" ]; then',
        '  printf "%s 424242 node codex-notify.mjs\\n424242 1 /opt/codex/bin/codex app-server --listen unix:// --managed-daemon\\n" "$PPID"',
        'else',
        '  printf "%s 424242\\n424242 1\\n" "$PPID"',
        'fi'
      ].join('\n') + '\n')
      chmodSync(join(root, 'bin/ps'), 0o755)
    } else {
      writeFileSync(join(root, 'bin/tmux'), '#!/bin/sh\nexit 1\n')
      if (options.noPane) {
        writeFileSync(join(root, 'bin/ps'), '#!/bin/sh\nexit 1\n')
        chmodSync(join(root, 'bin/ps'), 0o755)
      }
    }
    chmodSync(join(root, 'bin/tmux'), 0o755)
    // Computer Use wrapper shape: the previous notify runs as a direct child with the env intact.
    writeFileSync(join(root, 'bin/wrapper'), '#!/bin/sh\nshift 2\n"$@"\n')
    chmodSync(join(root, 'bin/wrapper'), 0o755)
    const rollout = join(root, 'codex/sessions/2026/09/30/rollout-2026-09-30-thread-current.jsonl')
    if (!options.missing) writeFileSync(rollout, [
      JSON.stringify({ type: 'session_meta', payload: { id: options.wrongSource ? 'thread-other' : 'thread-current' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.1-sol' } }),
      ...(options.noTokens ? [] : [JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
        total_token_usage: { total_tokens: 900000 }, last_token_usage: { total_tokens: 82000 }, model_context_window: 100000
      } } })])
    ].join('\n') + '\n')
    // Faithful CLI protocol: the installed script discovers the live runtime binding,
    // then calls the calibrated measurement command. All subprocess arguments are recorded.
    writeFileSync(join(root, 'dist/index.js'), `
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify(args) + '\\n')
if (args[0] === 'workspace-bootstrap') console.log(JSON.stringify({ bootstrap: { agents: ${JSON.stringify(options.activeAgent ? [{ id: 'codex-existing', family: 'codex', status: 'active', sessionId: 'thread-current' }] : [])} } }))
else if (args[0] === 'pane-agent-resolve') {
  const resolver = ${JSON.stringify(options.resolver ?? null)}
  if (resolver === 'fail') process.exit(3)
  if (resolver === 'tls-fail') {
    console.error('Error: Postgres at secret-host.example:6543 (database "private_db", ssl=require) does not support SSL connections.')
    process.exit(1)
  }
  console.log(JSON.stringify(resolver === 'refused' ? { ok: false, reason: 'no_matching_pane_evidence' }
    : { ok: true, family: 'codex', agentId: 'codex-live', sessionId: 'runtime-live', evidence: [resolver === 'channel-only' ? 'channel_state.self_report' : 'runtime_session.primaryPaneId'] }))
}
else if (args[0] === 'measure-context') {
  const source = fs.readFileSync(args[args.indexOf('--rollout-path') + 1], 'utf8')
  const records = source.trim().split('\\n').map(JSON.parse)
  const info = records.find(r => r.payload?.type === 'token_count')?.payload.info
  console.log(JSON.stringify(info ? { ok: true, sent: true, status: 'measured', measured: { usedTokens: info.last_token_usage.total_tokens, windowTokens: info.model_context_window, pct: 82, source: 'codex-rollout' }, resetObservation: ${JSON.stringify(options.resetObservation)} } : { ok: true, sent: false, status: 'missing_source' }))
} else console.log('{}')
`)
    const { next: config } = upsertCodexNotifyToml('', [process.execPath, join(root, 'scripts/codex-notify.mjs')])
    const command = JSON.parse(config.match(/^notify = (.+)$/m)![1]) as string[]
    const payload = JSON.stringify({ type: options.startup ? 'startup' : 'agent-turn-complete', 'thread-id': 'thread-current', cwd: root })
    const argv = options.wrapper ? [join(root, 'bin/wrapper'), 'turn-ended', '--previous-notify', ...command, payload] : [...command, payload]
    const result = spawnSync(argv[0], argv.slice(1), {
      encoding: 'utf8', timeout: 20000,
      env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, CODEX_HOME: join(root, 'codex'),
        TMUX: options.noPane ? '' : '/missing-codorq-notify-test,0,0', TMUX_PANE: options.noPane ? '' : options.daemon ? '%3' : '%900001', CODORQ_AGENT_ID: options.envless ? '' : options.mismatch ? 'codex-wrong' : 'codex-live',
        CODORQ_SESSION_ID: options.envless ? '' : options.sessionMismatch ? 'runtime-stale' : 'runtime-live', CODORQ_WORKSPACE_ID: 'ws-notify', CODORQ_AGENT_ROLES: options.roles ? 'dev,backend_dev' : '', CODORQ_AGENT_ROLE: '',
        CODORQ_CHANNEL_STATE_DIR: join(root, 'state'), CODORQ_CAPTURE_LOG_DIR: join(root, 'logs'), TEST_CALLS: join(root, 'calls.jsonl') }
    })
    assert.equal(result.status, 0, result.stderr)
    const logs = readdirSync(join(root, 'logs')).flatMap(file => readFileSync(join(root, 'logs', file), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
    let calls: string[][] = []
    try { calls = readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) } catch { /* startup may make no calls */ }
    return { logs, calls, stderr: result.stderr, stateFiles: readdirSync(join(root, 'state')) }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('installed notify measures the current thread against the live runtime binding (not thread id)', () => {
  const { logs, calls } = runNotify()
  const measure = calls.find(args => args[0] === 'measure-context')!
  assert.equal(measure[measure.indexOf('--session-id') + 1], 'runtime-live')
  assert.equal(measure[measure.indexOf('--agent-id') + 1], 'codex-live')
  assert.equal(measure[measure.indexOf('--tmux-pane') + 1], '%900001')
  assert.equal(logs[0].status, 'measured')
  assert.equal(logs[0].measured.pct, 82)
})

test('notify CLI fixture retains its CommonJS protocol beneath an ESM package boundary', () => {
  const parent = mkdtempSync(join(tmpdir(), 'codorq-notify-esm-parent-'))
  try {
    writeFileSync(join(parent, 'package.json'), JSON.stringify({ type: 'module' }))
    const { logs, calls } = runNotify({}, parent)
    assert.equal(logs[0].status, 'measured')
    const measure = calls.find(args => args[0] === 'measure-context')!
    assert.equal(measure[measure.indexOf('--session-id') + 1], 'runtime-live')
    assert.equal(measure[measure.indexOf('--agent-id') + 1], 'codex-live')
    const refused = runNotify({ resolver: 'refused' }, parent)
    assert.equal(refused.logs[0].reason, 'no_matching_pane_evidence')
    assert.equal(refused.calls.some(args => args[0] === 'measure-context'), false)
  } finally { rmSync(parent, { recursive: true, force: true }) }
})

for (const [name, options, status] of [
  ['missing rollout', { missing: true }, 'missing_source'],
  ['mismatched binding identity', { mismatch: true }, 'identity_mismatch'],
  ['mismatched rollout thread', { wrongSource: true }, 'source_identity_mismatch'],
  ['rollout without usage', { noTokens: true }, 'missing_source']
] as const) test(`notify exposes ${name} without a false sample`, () => {
  const { logs, calls } = runNotify(options)
  assert.equal(logs[0].status, status)
  if (name !== 'rollout without usage') assert.equal(calls.some(args => args[0] === 'measure-context'), false)
})

for (const [name, options, reason] of [
  ['a failed pane resolver', { resolver: 'fail' }, 'pane_resolver_failed'],
  ['a pane resolver refusal', { resolver: 'refused' }, 'no_matching_pane_evidence'],
  ['a pane backed only by self-report', { resolver: 'channel-only' }, 'pane_not_runtime_session_backed'],
  ['an injected agent id for another identity', { mismatch: true }, 'agent_env_conflict'],
  ['an injected session id for another session', { sessionMismatch: true }, 'session_env_conflict']
] as const) test(`notify names ${name} as its own identity refusal and takes no sample`, () => {
  const { logs, calls } = runNotify(options)
  assert.equal(logs[0].status, 'identity_mismatch')
  assert.equal(logs[0].reason, reason)
  assert.equal(logs[0].tmuxPane, '%900001')
  assert.equal(calls.some(args => args[0] === 'measure-context'), false)
})

test('a failed pane resolver keeps its exit detail and a self-report-only pane keeps its evidence', () => {
  assert.deepEqual(runNotify({ resolver: 'fail' }).logs[0].resolver, { exitStatus: 3, failureClass: 'no_stderr' })
  const [selfReport] = runNotify({ resolver: 'channel-only' }).logs
  assert.equal(selfReport.resolvedAgentId, 'codex-live')
  assert.deepEqual(selfReport.resolvedEvidence, ['channel_state.self_report'])
})

test('a resolver that dies at Postgres startup records only the fixed failure class', () => {
  const { logs } = runNotify({ resolver: 'tls-fail' })
  assert.equal(logs[0].reason, 'pane_resolver_failed')
  assert.deepEqual(logs[0].resolver, { exitStatus: 1, failureClass: 'postgres_ssl_unsupported' })
  assert.doesNotMatch(JSON.stringify(logs), /secret-host|6543|private_db|ssl=require/)
})

test('notify behind the Computer Use wrapper measures against the same live pane as a direct notify', () => {
  const { logs, calls } = runNotify({ wrapper: true })
  const measure = calls.find(args => args[0] === 'measure-context')!
  assert.equal(measure[measure.indexOf('--tmux-pane') + 1], '%900001')
  assert.deepEqual(logs.map(log => log.status), ['measured'])
})

test('notify run inside the shared Codex app-server daemon names the cause and never adopts its inherited pane', () => {
  const { logs, calls } = runNotify({ daemon: true })
  assert.deepEqual(logs.map(log => log.status), ['shared_app_server_daemon'])
  assert.equal(calls.some(args => args.includes('%3')), false, 'the daemon env pane must not be resolved or measured')
  assert.equal(calls.some(args => args[0] === 'measure-context'), false)
})

test('startup notify does not sample or trigger context policy', () => {
  const { logs, calls } = runNotify({ startup: true })
  assert.equal(logs.length, 0)
  assert.equal(calls.some(args => args[0] === 'measure-context'), false)
})

test('manual Codex notify without injected identity resolves the live runtime pane', () => {
  const { logs } = runNotify({ envless: true })
  assert.equal(logs[0].status, 'measured')
  assert.equal(logs[0].agentId, 'codex-live')
  assert.equal(logs[0].sessionId, 'runtime-live')
})

test('modern Codex cumulative-only usage is not treated as current calibrated context', () => {
  assert.equal(parseCodexRolloutUsage(JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens: 900000 }, model_context_window: 100000
  } } })), null)
})

test('current Codex event_msg usage uses last context, not cumulative session tokens', () => {
  const content = JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens: 900000 }, last_token_usage: { total_tokens: 82000 }, model_context_window: 100000
  } } })
  assert.deepEqual(parseCodexRolloutUsage(content), { usedTokens: 82000, windowTokens: 100000 })
  const usage = sampleCodexContextUsage({ readFileText: () => content, now: () => 0 }, { rolloutPath: '/r' })!
  assert.equal(usage.pct, 82)
  assert.notEqual(usage.calibrated, false)
})

test('Codex source without an explicit positive window cannot produce a calibrated sample', () => {
  for (const window of [undefined, 0, -1]) {
    const content = JSON.stringify({ type: 'token_count', info: { total_token_usage: { total_tokens: 82 }, model_context_window: window } })
    assert.equal(sampleCodexContextUsage({ readFileText: () => content, now: () => 0 }, { rolloutPath: '/r' }), null)
  }
})


for (const startup of [true, false]) test(`pane-less daemon ${startup ? 'startup' : 'turn end'} cannot mint identity or restart presence`, () => {
  const { calls, stderr, stateFiles } = runNotify({ daemon: true, startup, presence: true, roles: true, envless: true })
  assert.equal(calls.some(args => args[0] === 'agent-register'), false)
  assert.equal(calls.some(args => args[0] === 'channel-register'), false)
  assert.equal(calls.some(args => args.includes('%3')), false)
  assert.match(stderr, /presence_skipped: shared_app_server_daemon/)
  if (startup) assert.match(stderr, /registration_skipped: shared_app_server_daemon; no active agent for thread thread-current/)
  assert.deepEqual(stateFiles, [], 'no pane ownership/presence state or daemon records are minted')
})

test('pane-less startup may reuse an active thread identity without registration or presence writes', () => {
  const { calls, stderr, stateFiles } = runNotify({ daemon: true, startup: true, presence: true, roles: true, envless: true, activeAgent: true })
  assert.equal(calls.filter(args => args[0] === 'workspace-bootstrap').length, 1)
  assert.equal(calls.some(args => args[0] === 'agent-register' || args[0] === 'channel-register'), false)
  assert.doesNotMatch(stderr, /no active agent for thread/)
  assert.deepEqual(stateFiles, [])
})


test('missing pane evidence outside a shared daemon also refuses registration and presence', () => {
  const { calls, stderr, stateFiles } = runNotify({ noPane: true, startup: true, presence: true, roles: true, envless: true })
  assert.equal(calls.some(args => args[0] === 'agent-register' || args[0] === 'channel-register'), false)
  assert.match(stderr, /registration_skipped: missing_pane_evidence/)
  assert.match(stderr, /presence_skipped: missing_pane_evidence/)
  assert.deepEqual(stateFiles, [])
})

test('pane-backed startup preserves registration with the resolved pane', () => {
  const { calls, stderr } = runNotify({ startup: true, roles: true })
  const registration = calls.find(args => args[0] === 'agent-register')
  assert.ok(registration)
  assert.equal(registration[registration.indexOf('--primary-pane-id') + 1], '%900001')
  assert.doesNotMatch(stderr, /registration_skipped|presence_skipped/)
})


for (const ok of [true, false]) test(`installed notify preserves ${ok ? 'completed' : 'refused'} reset outcome separately from successful measurement`, () => {
  const cycleId = 'ec3a89cd-1868-4224-9099-150378ae9c24'
  const resetObservation = { ok, ...(ok ? {} : { reason: 'missing_explicit_compact_boundary' }), completedCycleIds: ok ? [cycleId] : [] }
  const { logs } = runNotify({ resetObservation })
  assert.equal(logs[0].status, 'measured')
  assert.deepEqual(logs[0].resetObservation, resetObservation)
})

test('notify reset diagnostics whitelist fields and reject secret-shaped reason or cycle values', () => {
  const { logs } = runNotify({ resetObservation: { ok: false, reason: 'proof=private-token', token: 'private-token', sourcePath: '/private/source', completedCycleIds: ['private-token'] } })
  assert.deepEqual(logs[0].resetObservation, { ok: false, completedCycleIds: [] })
  assert.doesNotMatch(JSON.stringify(logs), /private-token|private\/source/)
})
