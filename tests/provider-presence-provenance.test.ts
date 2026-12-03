import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

function fixture(command: string) {
  const root = mkdtempSync(join(tmpdir(), 'provider-presence-'))
  const repo = fileURLToPath(new URL('..', import.meta.url))
  mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'dist')); mkdirSync(join(root, 'state'))
  cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
  for (const script of ['session-channel-presence.mjs', 'channel-presence-heartbeat.mjs']) cpSync(join(repo, 'scripts', script), join(root, 'scripts', script))
  writeFileSync(join(root, 'scripts/agent-tab-title.mjs'), 'process.exit(0)\n')
  const log = join(root, 'calls.jsonl')
  writeFileSync(join(root, 'dist/index.js'), `import fs from 'node:fs';const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');const cmd=args[0];console.log(JSON.stringify(cmd==='workspace-resolve'?{ok:true,workspace:{id:'fixture'}}:cmd==='agent-register'?{agent:{id:'claude-fixture',sessionId:'canonical'}}:cmd==='channel-register'?{registration:{registrationId:'fixture',heartbeatIntervalMs:100}}:cmd==='channel-heartbeat'?{result:{ok:true}}:cmd==='session-touch'?{touched:true}:{ok:true,bootstrap:{agents:[]}}));`)
  const ps = join(root, 'fake-ps')
  writeFileSync(ps, '#!/bin/sh\nif [ "$TEST_PROVIDER_COMMAND" = "DENIED" ]; then exit 127; fi\nprintf "%s\\n" "$TEST_PROVIDER_COMMAND"\n')
  chmodSync(ps, 0o700)
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CODORQ_') && !['TMUX', 'TMUX_PANE', 'WEZTERM_PANE'].includes(k)))
  Object.assign(env, { CODORQ_CHANNEL_STATE_DIR: join(root, 'state'), CODORQ_SESSION_PRESENCE_PS: ps, TEST_PROVIDER_COMMAND: command })
  return { root, env, calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s) as string[]) : [] }
}

for (const command of ['node /nvm/bin/codex --no-daemon resume actual-codex', 'claude --resume different-native', 'node', 'DENIED']) {
  test(`presence hook refuses stale/unknown declared watch process before registration: ${command}`, () => {
    const h = fixture(command)
    try {
      const state = join(h.root, 'state/claude-native.json')
      const before = JSON.stringify({ agent: 'claude', agentId: 'stale-claude', sessionId: 'native', watchPid: process.pid, workspaceId: 'fixture' })
      writeFileSync(state, before)
      const result = spawnSync(process.execPath, [join(h.root, 'scripts/session-channel-presence.mjs'), '--agent', 'claude', '--mode', 'start', '--watch-pid', String(process.pid)], {
        env: h.env, input: JSON.stringify({ session_id: 'native', source: 'resume' }), encoding: 'utf8', timeout: 8000
      })
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, /provider_process_unverified/)
      assert.equal(h.calls().some(args => ['agent-register', 'session-start', 'channel-register', 'session-touch'].includes(args[0])), false)
      assert.equal(readFileSync(state, 'utf8'), before)
    } finally { rmSync(h.root, { recursive: true, force: true }) }
  })
}

for (const command of ['codex resume other', 'claude --resume other', 'claude', 'DENIED']) {
  test(`cached watch PID is reverified before a post-response shortcut: ${command}`, () => {
    const h = fixture(command)
    try {
      const state = join(h.root, 'state/claude-native.json')
      const before = JSON.stringify({ registrationId: 'stale', agent: 'claude', agentId: 'stale-claude', sessionId: 'native', watchPid: process.pid, workspaceId: 'fixture' })
      writeFileSync(state, before)
      const result = spawnSync(process.execPath, [join(h.root, 'scripts/session-channel-presence.mjs'), '--agent', 'claude', '--mode', 'start'], {
        env: h.env, input: JSON.stringify({ session_id: 'native', source: 'post-response' }), encoding: 'utf8', timeout: 8000
      })
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, /cached watch PID/)
      assert.equal(h.calls().some(args => ['agent-register', 'workspace-my-work', 'channel-register', 'session-touch'].includes(args[0])), false)
      assert.equal(readFileSync(state, 'utf8'), before)
    } finally { rmSync(h.root, { recursive: true, force: true }) }
  })
}

async function heartbeat(command: string, action: (h: ReturnType<typeof fixture>, child: ReturnType<typeof spawn>) => Promise<void>) {
  const h = fixture(command)
  const child = spawn(process.execPath, [join(h.root, 'scripts/channel-presence-heartbeat.mjs'), '--registration-id', 'fixture', '--agent-id', 'claude-fixture',
    '--agent-family', 'claude', '--session-id', 'canonical', '--native-session-id', 'native', '--expected-session', 'canonical', '--watch-pid', String(process.pid), '--interval-ms', '100'], { env: h.env, stdio: 'ignore' })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  try { await action(h, child) }
  finally {
    // Only the positively attributed child started above is stopped; watched process is untouched.
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await closed
    rmSync(h.root, { recursive: true, force: true })
  }
}

for (const command of ['codex resume other', 'claude --resume another-native']) {
  test(`heartbeat stops itself on positive provider/session mismatch without unregistering a live client: ${command}`, async () => {
    await heartbeat(command, async (h, child) => {
      for (let i = 0; i < 30 && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 40))
      assert.equal(child.exitCode, 0)
      assert.deepEqual(h.calls(), [])
    })
  })
}

for (const command of ['node', 'DENIED']) {
  test(`unknown heartbeat evidence neither renews nor declares the client dead: ${command}`, async () => {
    await heartbeat(command, async (h, child) => {
      await new Promise(r => setTimeout(r, 350))
      assert.equal(child.exitCode, null)
      assert.deepEqual(h.calls(), [])
    })
  })
}

test('matching heartbeat uses native alias for process evidence and retains canonical durable session', async () => {
  await heartbeat('claude --resume native', async (h, child) => {
    for (let i = 0; i < 30 && !h.calls().some(args => args[0] === 'session-touch'); i++) await new Promise(r => setTimeout(r, 40))
    assert.equal(child.exitCode, null)
    const calls = h.calls()
    assert.ok(calls.some(args => args[0] === 'channel-heartbeat'))
    assert.ok(calls.some(args => args[0] === 'session-touch' && args.includes('canonical')))
    assert.equal(calls.some(args => args[0] === 'agent-unregister'), false)
  })
})

test('clear forwards the observed startup alias while preserving the canonical runtime session', async () => {
  const h = fixture('claude --resume native')
  const argsPath = join(h.root, 'heartbeat-args.json')
  writeFileSync(join(h.root, 'scripts/channel-presence-heartbeat.mjs'), `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(argsPath)},JSON.stringify(process.argv.slice(2)))`)
  try {
    const result = spawnSync(process.execPath, [join(h.root, 'scripts/session-channel-presence.mjs'), '--agent', 'claude', '--mode', 'start', '--watch-pid', String(process.pid)], {
      env: { ...h.env, CODORQ_CHANNEL_INBOX_ENABLED: '0' }, input: JSON.stringify({ session_id: 'native-after-clear', source: 'clear' }), encoding: 'utf8', timeout: 8000
    })
    assert.equal(result.status, 0, result.stderr)
    for (let i = 0; i < 30 && !existsSync(argsPath); i++) await new Promise(r => setTimeout(r, 20))
    const args: string[] = JSON.parse(readFileSync(argsPath, 'utf8'))
    assert.equal(args[args.indexOf('--native-session-id')+1], 'native')
    assert.equal(args[args.indexOf('--session-id')+1], 'canonical')
  } finally { rmSync(h.root, { recursive: true, force: true }) }
})

// Process command lines as the 1.0 trial's Ubuntu 24.04 guest reported them for the documented
// interactive client, the npm-installed CLI and print mode (task 36969c2a).
for (const command of [
  'claude --dangerously-skip-permissions',
  'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js --dangerously-skip-permissions',
  '/usr/bin/claude -p --mcp-config /tmp/u/.mcp.json --dangerously-skip-permissions List the names of MCP tools'
]) {
  test(`Linux-shaped Claude process verifies and reaches registration: ${command}`, () => {
    const h = fixture(command)
    writeFileSync(join(h.root, 'scripts/channel-presence-heartbeat.mjs'), 'process.exit(0)\n')
    try {
      const result = spawnSync(process.execPath, [join(h.root, 'scripts/session-channel-presence.mjs'), '--agent', 'claude', '--mode', 'start', '--watch-pid', String(process.pid)], {
        env: { ...h.env, CODORQ_CHANNEL_INBOX_ENABLED: '0' }, input: JSON.stringify({ session_id: 'native', source: 'startup' }), encoding: 'utf8', timeout: 8000
      })
      assert.equal(result.status, 0, result.stderr)
      assert.doesNotMatch(result.stderr, /provider_process_unverified/)
      assert.ok(h.calls().some(args => args[0] === 'agent-register'))
    } finally { rmSync(h.root, { recursive: true, force: true }) }
  })
}

for (const [command, reason] of [
  ['DENIED', /\(process_not_listed:ps_exit_127\)/],
  ['node --inspect secret-prompt-text', /\(unrecognised_executable:node\)/],
  ['/opt/wrapper/run-agent.sh reviewer secret-prompt-text', /\(unrecognised_executable:run-agent\.sh\)/],
  ['codex resume other', /\(provider_family:codex\)/],
  ['claude --resume different-native', /\(native_session_mismatch\)/]
] as const) {
  test(`provider_process_unverified names its cause and the supported next step: ${command}`, () => {
    const h = fixture(command)
    try {
      const result = spawnSync(process.execPath, [join(h.root, 'scripts/session-channel-presence.mjs'), '--agent', 'claude', '--mode', 'start', '--watch-pid', String(process.pid)], {
        env: h.env, input: JSON.stringify({ session_id: 'native', source: 'resume' }), encoding: 'utf8', timeout: 8000
      })
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, /\] provider_process_unverified: refusing registration/)
      assert.match(result.stderr, reason)
      assert.match(result.stderr, /Supported launch shapes/)
      assert.doesNotMatch(result.stderr, /secret-prompt-text|\/opt\/wrapper/)
      assert.equal(h.calls().some(args => ['agent-register', 'session-start', 'channel-register'].includes(args[0])), false)
    } finally { rmSync(h.root, { recursive: true, force: true }) }
  })
}

test('a ps timeout is reported as ps_timeout, not as a missing process', () => {
  const h = fixture('claude')
  writeFileSync(join(h.root, 'fake-ps'), '#!/bin/sh\nsleep 5\n')
  try {
    const result = spawnSync(process.execPath, [join(h.root, 'scripts/session-channel-presence.mjs'), '--agent', 'claude', '--mode', 'start', '--watch-pid', String(process.pid)], {
      env: h.env, input: JSON.stringify({ session_id: 'native', source: 'resume' }), encoding: 'utf8', timeout: 12000
    })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /\(ps_timeout\)/)
  } finally { rmSync(h.root, { recursive: true, force: true }) }
})

function treeFixture(rows: Record<number, { ppid: number; command: string }>) {
  const h = fixture('unused')
  writeFileSync(join(h.root, 'scripts/channel-presence-heartbeat.mjs'), 'process.exit(0)\n')
  writeFileSync(join(h.root, 'fake-ps'), `#!/usr/bin/env node
const args = process.argv.slice(2);
const fmt = args[args.indexOf('-o') + 1];
const pid = Number(args[args.indexOf('-p') + 1]);
const rows = ${JSON.stringify(rows)};
const row = rows[pid];
if (!row) process.exit(1);
console.log(fmt.startsWith('ppid') ? String(row.ppid) : row.command);
`)
  chmodSync(join(h.root, 'fake-ps'), 0o700)
  return h
}

test('shell-wrapped Linux Claude SessionStart unwraps /bin/sh -c to the live provider PID and omits wrapper PID from state', () => {
  const h = treeFixture({
    5000: { ppid: 4999, command: 'claude --dangerously-skip-permissions' },
    5001: { ppid: 5000, command: '/bin/sh -c /opt/codorq/scripts/hooks/claude-session-start.sh' }
  })
  try {
    const result = spawnSync(process.execPath, [join(h.root, 'scripts/session-channel-presence.mjs'), '--agent', 'claude', '--mode', 'start', '--watch-pid', '5001'], {
      env: { ...h.env, CODORQ_TEST_PLATFORM: 'linux', CODORQ_CHANNEL_INBOX_ENABLED: '0' },
      input: JSON.stringify({ session_id: 'native', source: 'startup' }), encoding: 'utf8', timeout: 8000
    })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stderr, /provider_process_unverified/)
    assert.equal(h.calls().filter(args => args[0] === 'agent-register').length, 1)
    const state = JSON.parse(readFileSync(join(h.root, 'state/claude-native.json'), 'utf8'))
    assert.equal(state.watchPid, 5000, 'watchPid must be the live Claude provider, not the transient /bin/sh -c wrapper')
  } finally { rmSync(h.root, { recursive: true, force: true }) }
})

for (const [label, rows, cliArgs, payload, platform, expectedReason] of [
  ['missing ancestry (parent exited)', { 5001: { ppid: 5000, command: '/bin/sh -c /opt/codorq/hook.sh' } }, ['--agent', 'claude', '--watch-pid', '5001'], { session_id: 'native', source: 'startup' }, 'linux', /\(process_not_listed:ps_exit_1\)/],
  ['vanished ancestry (ppid <= 1)', { 5001: { ppid: 1, command: '/bin/sh -c /opt/codorq/hook.sh' } }, ['--agent', 'claude', '--watch-pid', '5001'], { session_id: 'native', source: 'startup' }, 'linux', /\(wrapper_parent_unavailable\)/],
  ['unrelated interactive shell (no -c)', { 5000: { ppid: 4999, command: 'claude' }, 5001: { ppid: 5000, command: '/bin/bash' } }, ['--agent', 'claude', '--watch-pid', '5001'], { session_id: 'native', source: 'startup' }, 'linux', /\(unrecognised_executable:bash\)/],
  ['unrelated script with -c after script path', { 5000: { ppid: 4999, command: 'claude' }, 5001: { ppid: 5000, command: '/bin/sh /opt/other.sh -c' } }, ['--agent', 'claude', '--watch-pid', '5001'], { session_id: 'native', source: 'startup' }, 'linux', /\(unrecognised_executable:sh\)/],
  ['non-Linux host does not unwrap shell wrapper', { 5000: { ppid: 4999, command: 'claude' }, 5001: { ppid: 5000, command: '/bin/sh -c /opt/codorq/hook.sh' } }, ['--agent', 'claude', '--watch-pid', '5001'], { session_id: 'native', source: 'startup' }, 'darwin', /\(unrecognised_executable:sh\)/],
  ['non-Claude provider (codex) does not unwrap shell wrapper', { 5000: { ppid: 4999, command: 'codex resume native' }, 5001: { ppid: 5000, command: '/bin/sh -c /opt/codorq/hook.sh' } }, ['--agent', 'codex', '--watch-pid', '5001'], { session_id: 'native', source: 'startup' }, 'linux', /\(unrecognised_executable:sh\)/],
  ['Claude post-response does not unwrap shell wrapper', { 5000: { ppid: 4999, command: 'claude' }, 5001: { ppid: 5000, command: '/bin/sh -c /opt/codorq/hook.sh' } }, ['--agent', 'claude', '--source', 'post-response', '--watch-pid', '5001'], { session_id: 'native', source: 'post-response' }, 'linux', /\(unrecognised_executable:sh\)/],
  ['payload pid present does not unwrap shell wrapper', { 5000: { ppid: 4999, command: 'claude' }, 5001: { ppid: 5000, command: '/bin/sh -c /opt/codorq/hook.sh' } }, ['--agent', 'claude', '--watch-pid', '5001'], { session_id: 'native', source: 'startup', pid: 5001 }, 'linux', /\(unrecognised_executable:sh\)/],
  ['conflicting foreign provider above wrapper', { 5000: { ppid: 4999, command: 'codex resume other' }, 5001: { ppid: 5000, command: '/bin/sh -c /opt/codorq/hook.sh' } }, ['--agent', 'claude', '--watch-pid', '5001'], { session_id: 'native', source: 'startup' }, 'linux', /\(provider_family:codex\)/],
  ['conflicting session above wrapper', { 5000: { ppid: 4999, command: 'claude --resume other-native' }, 5001: { ppid: 5000, command: '/bin/sh -c /opt/codorq/hook.sh' } }, ['--agent', 'claude', '--watch-pid', '5001'], { session_id: 'native', source: 'startup' }, 'linux', /\(native_session_mismatch\)/]
] as const) {
  test(`shell-wrapper unwrap refuses ${label} without registration`, () => {
    const h = treeFixture(rows)
    try {
      const result = spawnSync(process.execPath, [join(h.root, 'scripts/session-channel-presence.mjs'), ...cliArgs, '--mode', 'start'], {
        env: { ...h.env, CODORQ_TEST_PLATFORM: platform }, input: JSON.stringify(payload), encoding: 'utf8', timeout: 8000
      })
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, /provider_process_unverified/)
      assert.match(result.stderr, expectedReason)
      assert.equal(h.calls().some(args => ['agent-register', 'session-start', 'channel-register'].includes(args[0])), false)
    } finally { rmSync(h.root, { recursive: true, force: true }) }
  })
}
