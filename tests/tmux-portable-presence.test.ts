import test from 'node:test'
import assert from 'node:assert/strict'
import { createDefaultRealTerminalTmuxControl } from '../src/benchmark/real-terminal-executor.js'
import { IDENTITY_PANE_FORMAT, listPanePresenceSnapshots, TmuxCommandFailed, tmuxRunnerForSocket, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

test('per-server presence reads stable identity fields and command separately, preserving opaque pipes and exact server scope', () => {
  const calls: ReadonlyArray<string>[] = []
  const runner: TmuxRunner = args => {
    calls.push(args)
    assert.deepEqual(args.slice(0, 2), ['-S', '/tmp/own|socket'])
    if (args.at(-1) === IDENTITY_PANE_FORMAT) {
      assert.deepEqual(args.slice(2), ['list-panes', '-a', '-F', IDENTITY_PANE_FORMAT])
      return { status: 0, stdout: '%7|2|3|123|0|session|with_underscore\n', stderr: '' }
    }
    assert.deepEqual(args.slice(2), ['list-panes', '-a', '-F', '#{pane_id}|#{pane_current_command}'])
    return { status: 0, stdout: '%7|node|%99_0\n', stderr: '' }
  }
  const panes = listPanePresenceSnapshots(tmuxRunnerForSocket('/tmp/own|socket', runner))
  assert.deepEqual(panes, [{ paneId: '%7', windowIndex: 2, paneIndex: 3, pid: 123, dead: false,
    sessionName: 'session|with_underscore', paneTitle: '', currentPath: '', currentCommand: 'node|%99_0' }])
  assert.equal(calls.length, 2)
  assert.ok(calls.every(args => !args.some(arg => /pane_title|pane_current_path/.test(arg))), 'user-controlled UI fields never supply authority')
})

test('unreadable or malformed per-server command is unverifiable, never an empty presence set', () => {
  for (const command of [
    { status: 1, stdout: '', stderr: 'pane closed during observation' },
    { status: 0, stdout: '', stderr: '' },
    { status: 0, stdout: '%7|node\n%7|spoof', stderr: '' },
    { status: 0, stdout: '%7|node\n%99|spoof', stderr: '' },
    { status: 0, stdout: '%7|node\t123', stderr: '' },
    { status: 0, stdout: '%7|node', stderr: '', error: Object.assign(new Error('denied'), { code: 'EACCES' }) }
  ]) {
    assert.throws(() => listPanePresenceSnapshots(args => args.at(-1) === IDENTITY_PANE_FORMAT
      ? { status: 0, stdout: '%7|2|3|123|0|session', stderr: '' } : command), TmuxCommandFailed)
  }
  assert.throws(() => listPanePresenceSnapshots(() => ({ status: 0, stdout: '%7_2_3_123_0_session', stderr: '' })), TmuxCommandFailed)
})

test('benchmark pane allocation uses numeric prefix and opaque session tail for both creation paths', () => {
  const calls: string[][] = []
  const tmux = createDefaultRealTerminalTmuxControl(args => {
    calls.push(args)
    assert.equal(args[args.indexOf('-F') + 1], '#{pane_id}|#{window_index}|#{pane_index}|#{session_name}')
    return { status: 0, stdout: '%7|2|3|session|with_underscore\n' }
  })
  const input = { sessionName: 'session|with_underscore', windowName: 'worker', command: ['sleep', '30'] }
  assert.deepEqual(tmux.createSession(input), { paneId: '%7', target: 'session|with_underscore:2.3' })
  assert.deepEqual(tmux.createPane(input), { paneId: '%7', target: 'session|with_underscore:2.3' })
  assert.deepEqual(calls.map(args => args[0]), ['new-session', 'split-window'])
})

test('benchmark allocation refuses normalized tabs, extra records and unsafe numeric coordinates', () => {
  for (const stdout of ['%7_session_2_3', '%7|2|3', '%7|2|3|s\n%8|0|0|other', '%7|9007199254740993|3|s']) {
    const tmux = createDefaultRealTerminalTmuxControl(() => ({ status: 0, stdout }))
    assert.throws(() => tmux.createPane({ sessionName: 's', windowName: 'w', command: ['sleep', '30'] }), /unverifiable/)
  }
})
