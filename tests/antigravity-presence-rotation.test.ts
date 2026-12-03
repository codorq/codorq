import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Task 8dca9687 (2026-11-21). Each new Antigravity conversation runs in the same agy client and
// pane, and the native hook payload names no session source. Presence registered the new
// conversation as a competing session, the identity guard refused it, and the presence stage failed
// on every turn for both Gemini agents from 2026-11-16 19:59 UTC. A conversation change in the
// client and pane that the previous conversation's presence state recorded is a rotation.
const PANE = '%900801'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agy-presence-rotation-'))
  const repo = fileURLToPath(new URL('..', import.meta.url))
  for (const dir of ['scripts', 'dist', 'state', 'bin']) mkdirSync(join(root, dir))
  cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
  for (const script of ['session-channel-presence.mjs', 'channel-presence-heartbeat.mjs']) cpSync(join(repo, 'scripts', script), join(root, 'scripts', script))
  writeFileSync(join(root, 'scripts/agent-tab-title.mjs'), 'process.exit(0)\n')
  const log = join(root, 'calls.jsonl')
  // agent-register refuses, so presence stops right after registration and starts no daemon.
  writeFileSync(join(root, 'dist/index.js'), `import fs from 'node:fs';const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');const cmd=args[0];if(cmd==='agent-register'){process.stderr.write('fixture stop');process.exit(1)}console.log(JSON.stringify(cmd==='workspace-resolve'?{ok:true,workspace:{id:'fixture'}}:{ok:true}));`)
  const ps = join(root, 'bin/ps')
  writeFileSync(ps, '#!/bin/sh\nprintf "%s\\n" agy\n')
  // No tmux server: presence falls back to the hook's TMUX_PANE, as in a native hook.
  const tmux = join(root, 'bin/tmux')
  writeFileSync(tmux, '#!/bin/sh\nexit 1\n')
  chmodSync(ps, 0o700)
  chmodSync(tmux, 0o700)
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CODORQ_') && !['TMUX', 'TMUX_PANE', 'WEZTERM_PANE'].includes(k)))
  Object.assign(env, { CODORQ_CHANNEL_STATE_DIR: join(root, 'state'), CODORQ_SESSION_PRESENCE_PS: ps, CODORQ_SESSION_PRESENCE_TMUX: tmux, TMUX_PANE: PANE })
  const register = () => existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s) as string[]).find(args => args[0] === 'agent-register')
    : undefined
  return { root, env, register }
}

function previousConversation(root: string, overrides: Record<string, unknown> = {}) {
  writeFileSync(join(root, 'state/antigravity-conversation-a.json'), JSON.stringify({
    agent: 'antigravity', agentId: 'antigravity-fixture', sessionId: 'conversation-a', workspaceId: 'fixture',
    tmuxPane: PANE, watchPid: process.pid, ...overrides
  }))
}

function startConversationB(h: ReturnType<typeof fixture>) {
  return spawnSync(process.execPath, [join(h.root, 'scripts/session-channel-presence.mjs'), '--agent', 'antigravity', '--mode', 'start', '--watch-pid', String(process.pid)], {
    env: h.env, input: JSON.stringify({ sessionId: 'conversation-b', projectPath: h.root }), encoding: 'utf8', timeout: 15000
  })
}

const flag = (args: string[] | undefined, name: string) => args && args.includes(name) ? args[args.indexOf(name) + 1] : undefined

test('a new conversation in the same Antigravity client and pane registers as a rotation of that pane', () => {
  const h = fixture()
  try {
    previousConversation(h.root)
    startConversationB(h)
    const args = h.register()
    assert.ok(args, 'presence reached registration')
    assert.equal(flag(args, '--session'), 'conversation-b')
    assert.equal(flag(args, '--session-source'), 'clear')
    assert.equal(flag(args, '--primary-pane-id'), PANE)
  } finally { rmSync(h.root, { recursive: true, force: true }) }
})

for (const [name, overrides] of [
  ['a restarted client', { watchPid: 2147483000 }],
  ['another pane', { tmuxPane: '%900802' }],
  ['another workspace', { workspaceId: 'other' }]
] as const) {
  test(`a previous conversation in ${name} is not a rotation`, () => {
    const h = fixture()
    try {
      previousConversation(h.root, overrides)
      startConversationB(h)
      const args = h.register()
      assert.ok(args, 'presence reached registration')
      assert.equal(flag(args, '--session-source'), undefined)
    } finally { rmSync(h.root, { recursive: true, force: true }) }
  })
}
