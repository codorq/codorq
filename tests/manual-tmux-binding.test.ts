import test from 'node:test'
import assert from 'node:assert/strict'
import { detectManualTmuxBinding } from '../src/terminal/manual-tmux-binding.js'

test('manual tmux binding reports non-tmux mode without tmux evidence', () => {
  assert.deepEqual(detectManualTmuxBinding({}, () => { throw new Error('must not probe outside tmux unless explicitly opted in') }), { inTmux: false })
  const unavailable = () => ({ status: 1, stdout: '' })
  assert.deepEqual(detectManualTmuxBinding({}, unavailable), { inTmux: false })
  assert.deepEqual(detectManualTmuxBinding({ TMUX: '/tmp/tmux.sock' }, unavailable), { inTmux: false })
})

test('environment-free ancestry detection is an explicit bounded opt-in', () => {
  const calls: string[] = []
  const result = detectManualTmuxBinding({}, (command, args, options) => {
    calls.push(command)
    assert.equal(options.timeout, 2000)
    if (command === 'ps') return { status: 0, stdout: `${process.pid} 12345\n12345 1` }
    if (args[0] === 'list-panes') return { status: 0, stdout: '%901322\t12345\ttns-probe\t0\t0' }
    return { status: 0, stdout: args.at(-1) === '#S' ? 'tns-probe' : '0' }
  }, true)
  assert.equal(result.binding?.primaryPaneId, '%901322')
  assert.deepEqual(calls, ['tmux', 'ps', 'tmux', 'tmux'])
})

// The resolver validates TMUX_PANE against the live pane list and this process's ancestry, so a
// probe must answer those two queries as well as the session/window metadata lookup.
function liveTmuxProbe(onMetadataProbe: (args: string[]) => { status: number; stdout: string }) {
  return (command: string, args: string[]) => {
    if (command === 'ps') return { status: 0, stdout: `${process.pid} 12345\n12345 1` }
    assert.equal(command, 'tmux')
    if (args[0] === 'list-panes') return { status: 0, stdout: '%901321\t12345\ttns-codorq-work\t4\t0' }
    return onMetadataProbe(args)
  }
}

test('manual tmux binding captures current pane and probes session/window metadata', () => {
  const binding = detectManualTmuxBinding(
    { TMUX: '/tmp/tmux.sock,123,0', TMUX_PANE: '%901321' },
    liveTmuxProbe((args) => {
      assert.deepEqual(args.slice(0, 4), ['display-message', '-p', '-t', '%901321'])
      assert.ok(args.at(-1) === '#S' || args.at(-1) === '#I')
      return { status: 0, stdout: args.at(-1) === '#S' ? 'tns-codorq-work\n' : '4\n' }
    })
  )

  assert.deepEqual(binding, {
    inTmux: true,
    binding: {
      backend: 'tmux',
      primaryPaneId: '%901321',
      tmuxSessionName: 'tns-codorq-work',
      primaryWindowIndex: 4
    }
  })
})

test('manual tmux binding prefers explicit env session/window over tmux probe', () => {
  let metadataProbed = false
  const binding = detectManualTmuxBinding(
    {
      TMUX: '/tmp/tmux.sock,123,0',
      TMUX_PANE: '%901321',
      CODORQ_TMUX_SESSION_NAME: 'tns-explicit-session',
      CODORQ_TMUX_WINDOW_INDEX: '2'
    },
    liveTmuxProbe(() => {
      metadataProbed = true
      return { status: 1, stdout: '' }
    })
  )

  assert.equal(metadataProbed, false, 'probe should not run when env has complete evidence')
  assert.deepEqual(binding.binding, {
    backend: 'tmux',
    primaryPaneId: '%901321',
    tmuxSessionName: 'tns-explicit-session',
    primaryWindowIndex: 2
  })
})

test('manual metadata keeps a session delimiter opaque and refuses multiline or unreadable metadata', () => {
  for (const session of ['session|with_underscore', 'session\nspoof']) {
    const binding = detectManualTmuxBinding({ TMUX: '/tmp/sock', TMUX_PANE: '%901321' }, liveTmuxProbe(args => ({
      status: 0, stdout: args.at(-1) === '#S' ? session + '\n' : '4\n'
    })))
    assert.equal(binding.binding?.tmuxSessionName, session.includes('\n') ? undefined : session)
    assert.equal(binding.binding?.primaryPaneId, '%901321', 'metadata cannot replace ancestry-proven pane')
  }
  const binding = detectManualTmuxBinding({ TMUX: '/tmp/sock', TMUX_PANE: '%901321' }, liveTmuxProbe(args => ({
    status: args.at(-1) === '#I' ? 1 : 0, stdout: 'session'
  })))
  assert.equal(binding.binding?.tmuxSessionName, undefined)
  assert.equal(binding.binding?.primaryWindowIndex, undefined)
})
