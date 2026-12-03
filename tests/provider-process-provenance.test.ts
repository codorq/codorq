import test from 'node:test'
import assert from 'node:assert/strict'
import { selectPaneProcessPid } from '../src/core/sessions.js'

const native = '01a114ac-309a-7960-86e2-93a79f49bfb0'
const root = { pid: 92293, ppid: 80076, command: `node /nvm/bin/codex --no-daemon resume ${native}` }

test('observed wrong Claude claim cannot borrow live Codex PID92293', () => {
  assert.equal(selectPaneProcessPid(root.pid, root.pid, [root], { family: 'claude', nativeSessionId: '7d4225d8' }), undefined)
})

test('recycled pane root cannot borrow a different native conversation of the same family', () => {
  assert.equal(selectPaneProcessPid(root.pid, root.pid, [root], { family: 'codex', nativeSessionId: 'stale-provider-session' }), undefined)
})

test('generic Node and arbitrary foreground commands do not prove provider ownership', () => {
  for (const command of ['node', 'node /repo/build.js', 'vim', '/usr/bin/python script.py']) {
    assert.equal(selectPaneProcessPid(root.pid, root.pid, [{ ...root, command }], { family: 'codex', nativeSessionId: native }), undefined, command)
  }
})

test('provider words in another program arguments cannot manufacture executable provenance', () => {
  for (const command of ['echo codex resume '+native, 'node /repo/tool.js claude --resume '+native, 'sh -c "codex resume '+native+'"']) {
    assert.equal(selectPaneProcessPid(root.pid, root.pid, [{ ...root, command }], { family: 'codex', nativeSessionId: native }), undefined, command)
  }
})

test('matching Codex native conversation retains its real process', () => {
  assert.equal(selectPaneProcessPid(root.pid, 99999, [root], { family: 'codex', nativeSessionId: native }), root.pid)
})

test('a shell selects the outer owning provider, not its transient tool or a nested other provider', () => {
  const rows = [
    { pid: 80076, ppid: 1, command: 'zsh' }, root,
    { pid: 92294, ppid: root.pid, command: 'node /repo/hooks/tool.mjs' },
    { pid: 92295, ppid: 92294, command: 'claude --resume foreign' }
  ]
  assert.equal(selectPaneProcessPid(80076, 92295, rows, { family: 'codex', nativeSessionId: native }), root.pid)
  assert.equal(selectPaneProcessPid(80076, 92295, rows, { family: 'claude', nativeSessionId: 'foreign' }), undefined)
})

test('multiple independent provider owners in one pane remain ambiguous', () => {
  assert.equal(selectPaneProcessPid(80076, root.pid, [
    { pid: 80076, ppid: 1, command: 'zsh' }, root,
    { pid: 92296, ppid: 80076, command: `codex resume ${native}` }
  ], { family: 'codex', nativeSessionId: native }), undefined)
})

for (const [family, command] of [
  ['claude', `claude --resume ${native}`],
  ['claude', `node /pkg/@anthropic-ai/claude-code/cli.js --session-id=${native}`],
  ['antigravity', `agy --resume ${native}`],
  ['opencode', `opencode --session ${native}`]
]) test(`matching ${family} executable/session is positive ownership evidence: ${command.split(' ')[0]}`, () => {
  assert.equal(selectPaneProcessPid(root.pid, undefined, [{ ...root, command }], { family, nativeSessionId: native }), root.pid)
  assert.equal(selectPaneProcessPid(root.pid, undefined, [{ ...root, command }], { family, nativeSessionId: 'stale' }), undefined)
})
