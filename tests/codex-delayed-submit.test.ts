import test from 'node:test'
import assert from 'node:assert/strict'
import { sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, TmuxCommandFailed, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

const prompt = 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'
const screen = (text: string, above = 'Worked for 2m 45s • 21:08') =>
  `${above}\n\n› ${text}\n\n  GPT-6-Luna high · Context 63% used · weekly 49% left\n  ⚠ 2 warnings · f2 to view\n`
const empty = screen('')

function fixture(afterDelay?: string, ignoreFirst = true) {
  const calls: string[][] = []
  const waits: number[] = []
  let capture = screen(prompt)
  let submits = 0
  let delayed = false
  let panePid = 300
  let cliPid = 301
  let unreadable = false
  const runner: TmuxRunner = args => {
    calls.push([...args])
    if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) {
      submits++
      if (!ignoreFirst || (delayed && submits === 2)) capture = screen('', `› ${prompt}\n• Working (1s • esc to interrupt)`)
    }
    return { status: unreadable && args[0] === 'capture-pane' ? 1 : 0, stderr: '', stdout:
      args[0] === 'capture-pane' ? capture
      : args.includes('#{pane_id}|#{pane_pid}') ? `%3|${panePid}`
      : args.includes('#{pane_current_command}') ? 'codex'
      : args.includes('#{pane_pid}') ? String(panePid) : '' }
  }
  const opts = { family: 'codex', settleMs: 1, delayedRetryMs: 1200,
    processLister: () => [{ pid: panePid, ppid: 1, command: 'zsh' }, { pid: cliPid, ppid: panePid, command: 'codex --no-daemon' }],
    sleeper: (ms: number) => {
      waits.push(ms)
      if (ms === 1200) { delayed = true; if (afterDelay) capture = afterDelay }
    }
  }
  return { runner, opts, calls, waits, submits: () => submits,
    changeProcess: () => { cliPid++ }, changePane: () => { panePid++ }, unreadable: () => { unreadable = true } }
}

test('Codex ignored first Enter gets one delayed retry, with no immediate key storm or repaste', () => {
  const f = fixture()
  const result = sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts)
  assert.equal(result.status, 'delivered')
  assert.deepEqual(result.attempts.filter(a => a.action.includes('enter')).map(a => a.action), ['initial_enter', 'delayed_enter_retry'])
  assert.equal(f.submits(), 2)
  assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
  assert.equal(f.calls.some(c => c.includes('C-u')), false)
})

test('Codex initial submission succeeds without any delayed mutation', () => {
  const f = fixture(undefined, false)
  assert.equal(sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts).status, 'delivered')
  assert.equal(f.submits(), 1)
  assert.ok(!f.waits.includes(1200))
})

test('Codex late acknowledgement after consumed input waits without sending another Enter', () => {
  const f = fixture(screen('', `› ${prompt}\n• Working (1s • esc to interrupt)`))
  const runner: TmuxRunner = args => {
    const result = f.runner(args)
    return args[0] === 'capture-pane' && f.submits() === 1 && !f.waits.includes(1200)
      ? { status: 0, stdout: empty, stderr: '' } : result
  }
  assert.equal(sendTextToTargetWithEnterVerification('%3', prompt, runner, f.opts).status, 'delivered')
  assert.equal(f.submits(), 1)
})

for (const [name, capture] of Object.entries({
  edited: screen(`${prompt} wait, not yet`),
  truncated: screen(prompt.slice(0, 55)),
  busy: screen(prompt, '• Working (1s • esc to interrupt)'),
  consumed: empty,
  history: screen('', `› ${prompt}\nWorked for 2m 45s`)
})) {
  test(`Codex delayed check preserves ${name} input and never sends a second key`, () => {
    const f = fixture(capture)
    try { sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts) } catch (error) {
      assert.ok(error instanceof TmuxDeliveryFailed)
    }
    assert.equal(f.submits(), 1)
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
  })
}

for (const change of ['changeProcess', 'changePane', 'unreadable'] as const) {
  test(`Codex delayed ${change} refuses retry on uncertain or rebound identity`, () => {
    const f = fixture()
    const sleeper = f.opts.sleeper
    f.opts.sleeper = ms => { sleeper(ms); if (ms === 1200) f[change]() }
    assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts),
      error => error instanceof TmuxDeliveryFailed || (change === 'unreadable' && error instanceof TmuxCommandFailed))
    assert.equal(f.submits(), 1)
  })
}

test('Codex an old echoed identical wake is not a new submission receipt', () => {
  const oldEcho = `› ${prompt}\n• Previous check-in completed.\nWorked for 2m 45s`
  const f = fixture(screen('', oldEcho))
  const runner: TmuxRunner = args => {
    const result = f.runner(args)
    return args[0] === 'capture-pane' && f.submits() === 0
      ? { status: 0, stdout: screen(prompt, oldEcho), stderr: '' } : result
  }
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, runner, f.opts), TmuxDeliveryFailed)
  assert.equal(f.submits(), 1)
})
