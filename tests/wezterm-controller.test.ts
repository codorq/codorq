import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import {
  openWezTermForTmuxSession,
  setWezTermTitles,
  verifyWezTermPaneForTmux,
  activateWezTermWindow,
  weztermAvailable,
  normalizeWezTermPaneTitle,
  matchWezTermPaneByLabels,
  WezTermNotInstalled,
  WezTermCommandFailed,
  type WezTermRunner
} from '../src/terminal/wezterm-controller.js'

interface RecordedCall {
  args: string[]
}

interface MockOptions {
  binaryMissing?: boolean
  spawnStdout?: string
  failOn?: (args: ReadonlyArray<string>) => boolean
}

function makeMockRunner(opts: MockOptions = {}): {
  runner: WezTermRunner
  calls: RecordedCall[]
} {
  const calls: RecordedCall[] = []
  const runner: WezTermRunner = args => {
    calls.push({ args: [...args] })
    if (opts.binaryMissing) {
      const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException
      return { status: null, stdout: '', stderr: '', error: err }
    }
    if (opts.failOn && opts.failOn(args)) {
      return { status: 1, stdout: '', stderr: 'mock-failure' }
    }
    if (args[0] === 'cli' && args[1] === 'spawn') {
      return { status: 0, stdout: opts.spawnStdout ?? '42\n', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { runner, calls }
}

test('weztermAvailable returns false when binary is missing', () => {
  const { runner } = makeMockRunner({ binaryMissing: true })
  assert.equal(weztermAvailable(runner), false)
})

test('weztermAvailable returns true when --version succeeds', () => {
  const { runner } = makeMockRunner()
  assert.equal(weztermAvailable(runner), true)
})

test('openWezTermForTmuxSession returns WezTermFallbackSignal when binary missing (no exception)', () => {
  const { runner, calls } = makeMockRunner({ binaryMissing: true })

  const result = openWezTermForTmuxSession(
    { tmuxSessionName: 'tns-codorq-ws-x', workspaceTitle: 'Codorq Runtime' },
    runner
  )

  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.reason, 'wezterm_not_installed')
    assert.match(result.message, /wezterm/)
  }
  assert.equal(calls.length, 1, 'only --version probe attempted')
  assert.deepEqual(calls[0].args, ['--version'])
})

test('openWezTermForTmuxSession spawns new window attached to tmux and sets titles via CLI', () => {
  const { runner, calls } = makeMockRunner({ spawnStdout: '%17\n' })

  const result = openWezTermForTmuxSession(
    {
      tmuxSessionName: 'tns-codorq-ws-codorq-runtime',
      workspaceTitle: 'Codorq Runtime',
      cwd: '/tmp/ws'
    },
    runner
  )

  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.paneId, '%17')
    assert.equal(result.tabTitle, 'Codorq Runtime · [tmux]')
    assert.equal(result.tmuxSessionName, 'tns-codorq-ws-codorq-runtime')
  }

  const sequence = calls.map(c => c.args)
  assert.deepEqual(sequence[0], ['--version'], 'availability probe first')
  assert.deepEqual(sequence[1], [
    'cli', 'spawn', '--new-window', '--cwd', '/tmp/ws',
    '--', 'tmux', 'attach-session', '-t', 'tns-codorq-ws-codorq-runtime'
  ], 'spawn args wire wezterm to tmux session')
  assert.deepEqual(sequence[2], ['cli', 'set-tab-title', '--pane-id', '%17', 'Codorq Runtime · [tmux]'])
  assert.deepEqual(sequence[3], ['cli', 'set-window-title', '--pane-id', '%17', 'Codorq Runtime · [tmux]'])
})

test('setWezTermTitles uses CLI subcommands, not OSC', () => {
  const { runner, calls } = makeMockRunner()

  setWezTermTitles('%17', 'Codorq Runtime', runner)

  const sequence = calls.map(c => c.args.join(' '))
  assert.ok(sequence.some(s => s === 'cli set-tab-title --pane-id %17 Codorq Runtime'))
  assert.ok(sequence.some(s => s === 'cli set-window-title --pane-id %17 Codorq Runtime'))
  for (const call of calls) {
    for (const arg of call.args) {
      assert.ok(!arg.includes(']'), `arg must not contain OSC escape: ${JSON.stringify(arg)}`)
    }
  }
})

test('activateWezTermWindow calls cli activate-pane with the given paneId', () => {
  const { runner, calls } = makeMockRunner()
  activateWezTermWindow('%42', runner)
  assert.deepEqual(calls[0].args, ['cli', 'activate-pane', '--pane-id', '%42'])
})

test('module source emits no OSC escape sequences for titles (regression guard)', () => {
  const sourcePath = new URL('../src/terminal/wezterm-controller.ts', import.meta.url)
  const source = readFileSync(sourcePath, 'utf8')
  assert.ok(!source.includes(']'), 'source must not contain raw OSC escape')
  assert.ok(!source.includes('\\u001b]'), 'source must not contain encoded OSC escape')
  assert.ok(!source.includes('\\x1b]'), 'source must not contain hex OSC escape')
  assert.ok(!source.includes('\\033]'), 'source must not contain octal OSC escape')
})

test('WezTermCommandFailed thrown on non-zero exit; spawn failure carries stderr', () => {
  const { runner } = makeMockRunner({
    failOn: args => args[0] === 'cli' && args[1] === 'spawn'
  })
  assert.throws(
    () =>
      openWezTermForTmuxSession(
        { tmuxSessionName: 'tns-codorq-ws-x', workspaceTitle: 'X' },
        runner
      ),
    (err: unknown) =>
      err instanceof WezTermCommandFailed &&
      err.args[0] === 'cli' &&
      err.args[1] === 'spawn' &&
      err.stderr.includes('mock-failure')
  )
})

test('empty stdout from cli spawn raises WezTermCommandFailed (no silent success)', () => {
  const { runner } = makeMockRunner({ spawnStdout: '   \n' })
  assert.throws(
    () =>
      openWezTermForTmuxSession(
        { tmuxSessionName: 'tns-codorq-ws-x', workspaceTitle: 'X' },
        runner
      ),
    (err: unknown) => err instanceof WezTermCommandFailed
  )
})

test('WezTermNotInstalled is distinct from WezTermCommandFailed (typed errors)', () => {
  const err = new WezTermNotInstalled()
  assert.equal(err.code, 'WEZTERM_NOT_INSTALLED')
  assert.equal(err.name, 'WezTermNotInstalled')
})

const weztermAvailableForIntegration =
  spawnSync('wezterm', ['--version'], { stdio: 'ignore' }).status === 0
const tmuxAvailableForIntegration =
  spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0
const runWezTermIntegration = process.env.CODORQ_RUN_WEZTERM_INTEGRATION === '1'
const skipIntegration = !runWezTermIntegration
  ? 'set CODORQ_RUN_WEZTERM_INTEGRATION=1 to run live WezTerm GUI integration'
  : !weztermAvailableForIntegration
    ? 'wezterm not available on this host'
    : !tmuxAvailableForIntegration
      ? 'tmux not available on this host'
      : false

test(
  'integration: open real WezTerm window attached to a real tmux session and verify tab title',
  { skip: skipIntegration },
  () => {
    const sessionName = `codorq-test-${Date.now()}`
    const title = `Codorq Test ${Date.now()}`

    const tmuxNew = spawnSync('tmux', ['new-session', '-d', '-s', sessionName])
    assert.equal(tmuxNew.status, 0)

    try {
      const result = openWezTermForTmuxSession({
        tmuxSessionName: sessionName,
        workspaceTitle: title
      })
      assert.equal(result.ok, true, 'real wezterm spawn must report ok')
      if (result.ok) {
        assert.ok(result.paneId.length > 0, 'paneId returned from cli spawn')
        const listing = spawnSync('wezterm', ['cli', 'list'], { encoding: 'utf8' })
        assert.equal(listing.status, 0, 'wezterm cli list reachable after spawn')
        assert.ok(
          listing.stdout.includes(result.paneId.replace(/^%/, '')),
          'new pane id appears in wezterm cli list'
        )
        spawnSync('wezterm', ['cli', 'kill-pane', '--pane-id', result.paneId], { stdio: 'ignore' })
      }
    } finally {
      spawnSync('tmux', ['kill-session', '-t', sessionName], { stdio: 'ignore' })
    }
  }
)

test('normalizeWezTermPaneTitle strips the " - [tmux]" suffix and whitespace', () => {
  assert.equal(normalizeWezTermPaneTitle('codorq-runtime - [tmux]'), 'codorq-runtime')
  assert.equal(normalizeWezTermPaneTitle('codorq-runtime · [tmux]'), 'codorq-runtime')
  assert.equal(normalizeWezTermPaneTitle('  orb2 -  [tmux] '), 'orb2')
  assert.equal(normalizeWezTermPaneTitle('codorq · session'), 'codorq · session')
  assert.equal(normalizeWezTermPaneTitle('[tmux]'), '[tmux]')
})

test('matchWezTermPaneByLabels reads tab_title and window_title, suffix-normalized', () => {
  const panes = [
    { pane_id: 0, window_title: '', tab_title: 'other - [tmux]' },
    { pane_id: 7, window_title: '', tab_title: 'codorq-runtime · [tmux]' },
    { pane_id: 43, window_title: 'codorq · sess', tab_title: '' }
  ]
  assert.equal(matchWezTermPaneByLabels(panes, ['codorq-runtime'])?.paneId, '7')
  assert.equal(matchWezTermPaneByLabels(panes, ['codorq · sess'])?.paneId, '43')
  assert.equal(matchWezTermPaneByLabels(panes, ['nope']), undefined)
  assert.equal(matchWezTermPaneByLabels(panes, ['']), undefined, 'empty labels never match empty titles')
  assert.equal(matchWezTermPaneByLabels('not-an-array', ['codorq-runtime']), undefined)
})

for (const scenario of ['same-client', 'foreign-client', 'missing-pane', 'no-client', 'invalid-json', 'command-failure', 'exception']) {
  test(`verifyWezTermPaneForTmux requires physical tty association: ${scenario}`, () => {
    const calls: Array<{ command: string; args: string[] }> = []
    const run = ((command: string, args: string[]) => {
      calls.push({ command, args })
      if (scenario === 'exception') throw new Error('lookup failed')
      if (scenario === 'command-failure') return { status: 1, stdout: '' }
      if (command === 'tmux' && args[0] === 'display-message') {
        assert.deepEqual(args, ['display-message', '-t', '%900481', '-p', '#{session_id}'])
        return { status: 0, stdout: '$7' }
      }
      if (command === 'tmux') return { status: 0, stdout: scenario === 'no-client' ? '' : '/dev/ttys042' }
      assert.deepEqual(args, ['cli', 'list', '--format', 'json'])
      return { status: 0, stdout: scenario === 'invalid-json' ? '{' : JSON.stringify([
        { pane_id: 47, tty_name: scenario === 'foreign-client' ? '/dev/ttys099' : '/dev/ttys042' },
        { pane_id: 99, tty_name: '/dev/ttys099' }
      ].filter(pane => scenario !== 'missing-pane' || pane.pane_id !== 47)) }
    }) as any
    assert.equal(verifyWezTermPaneForTmux('47', '%900481', run), scenario === 'same-client')
    assert.ok(calls.every(call => !call.args.some(arg => arg.startsWith('set-'))), 'verification is read-only')
  })
}

test('verifyWezTermPaneForTmux rejects absent or malformed physical identifiers without lookup', () => {
  const run = (() => { throw new Error('must not run') }) as any
  for (const [pane, tmux] of [['', '%1'], ['47', ''], ['foreign', '%1'], ['47', '1']]) {
    assert.equal(verifyWezTermPaneForTmux(pane, tmux, run), false)
  }
})
