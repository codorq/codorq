import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyPaneForRedrive, classifyRoutineWakeComposer, hasVisibleAgentWorkInPane,
  sendTextToTargetWithEnterVerification, sendTextToTargetWithEnterVerificationAsync, TmuxDeliveryFailed, type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

const prompt = 'codorq-wake: check-in'
const pane = (input = '', status = 'Worked for 12s • 19:22', footer = '') =>
  `${status}\n\n› ${input}\n\n  GPT-6-Luna medium · Context 64% used\n${footer}\n`
const wrapped = '• Working (21m 29s • esc to\n  interrupt)'
const mutations = (calls: string[][]) => calls.filter(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0]))
const enters = (calls: string[][]) => calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter')))

function fixture(initial = pane(), change: 'none' | 'busy-before-paste' | 'busy-before-enter' | 'identity-before-enter' | 'ignored-enter' = 'none') {
  let screen = initial
  let buffer = ''
  let pasted = false
  let insertionRead = false
  let cliPid = 301
  const calls: string[][] = []
  const runner: TmuxRunner = args => {
    calls.push([...args])
    if (args[0] === 'capture-pane') {
      if (pasted && insertionRead && change === 'busy-before-enter') screen = pane(prompt, wrapped)
      const result = screen
      if (pasted) insertionRead = true
      return { status: 0, stdout: result, stderr: '' }
    }
    if (args[0] === 'set-buffer') buffer = args.at(-1) || ''
    if (args[0] === 'paste-buffer') {
      screen = pane(buffer)
      pasted = true
      if (change === 'identity-before-enter') cliPid++
    }
    if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter')) && change !== 'ignored-enter') {
      screen = pane('', `› ${prompt}\n• Working (1s • esc to interrupt)`)
    }
    const format = args.at(-1) || ''
    if (format === '#{pane_width}:#{pane_height}' && change === 'busy-before-paste') screen = pane('', wrapped)
    const stdout = format === '#{pane_width}:#{pane_height}' ? '120:40'
      : format === '#{pane_id}|#{pane_pid}' ? '%3|300'
      : format === '#{pane_current_command}' ? 'codex' : '0'
    return { status: 0, stdout, stderr: '' }
  }
  const opts = { family: 'codex', refuseSubmitWhileBusy: true, settleMs: 0,
    processLister: () => [{ pid: 300, ppid: 1, command: 'zsh' }, { pid: cliPid, ppid: 300, command: 'codex --no-daemon' }] }
  return { runner, calls, opts }
}

test('wrapped Codex working clock is busy in both delivery and redrive classifiers', () => {
  const screen = pane('', wrapped)
  const f = fixture(screen)
  assert.equal(hasVisibleAgentWorkInPane('%3', f.runner), true)
  const facts = classifyPaneForRedrive({ lines: screen.split('\n'), styledLines: null }, prompt)
  assert.equal(facts.readable && facts.busy, true)
})

test('quiet Codex tool phase with active native footer is busy', () => {
  const screen = pane('', '• Running tool\n  + Show details', '  esc to interrupt')
  const f = fixture(screen)
  assert.equal(hasVisibleAgentWorkInPane('%3', f.runner), true)
  const facts = classifyPaneForRedrive({ lines: screen.split('\n'), styledLines: null }, prompt)
  assert.equal(facts.readable && facts.busy, true)
})

test('old wrapped working output above completed prose does not hold an idle Codex pane', () => {
  const f = fixture(pane('', `${wrapped}\n• Finished validation.\nWorked for 12s`))
  assert.equal(hasVisibleAgentWorkInPane('%3', f.runner), false)
})

for (const [name, input] of Object.entries({ single: prompt, concatenated: prompt + prompt, user: 'wait, do not submit', suffixed: prompt + ' wait, do not submit' })) {
  test(`routine Codex delivery never pastes into ${name} composer`, () => {
    const f = fixture(pane(input))
    assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts), TmuxDeliveryFailed)
    assert.deepEqual(mutations(f.calls), [])
  })
}

test('busy turn appearing after geometry read refuses before paste', () => {
  const f = fixture(pane(), 'busy-before-paste')
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts),
    e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'target_busy_before_insert')
  assert.deepEqual(mutations(f.calls), [])
})

test('busy turn appearing after insertion verification refuses the first Enter', () => {
  const f = fixture(pane(), 'busy-before-enter')
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts),
    e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'target_busy_before_submit')
  assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
  assert.deepEqual(enters(f.calls), [])
})

test('changed native Codex process after paste refuses Enter', () => {
  const f = fixture(pane(), 'identity-before-enter')
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts),
    e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'target_identity_changed')
  assert.deepEqual(enters(f.calls), [])
})

test('second routine attempt preserves first unsubmitted wake without another paste or Enter', () => {
  const f = fixture(pane(), 'ignored-enter')
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts), TmuxDeliveryFailed)
  const firstPastes = f.calls.filter(c => c[0] === 'paste-buffer').length
  const firstEnters = enters(f.calls).length
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts), TmuxDeliveryFailed)
  assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, firstPastes)
  assert.equal(enters(f.calls).length, firstEnters)
})

test('empty or known-placeholder Codex composer still receives exactly one verified wake', () => {
  for (const input of ['', 'Ask Codex to do anything']) {
    const f = fixture(pane(input))
    assert.equal(sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts).status, 'delivered')
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(enters(f.calls).length, 1)
  }
})

test('native modal cannot receive a routine Codex paste', () => {
  const f = fixture('Allow command?\n❯ 1. Yes\n  2. No\n')
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts), TmuxDeliveryFailed)
  assert.deepEqual(mutations(f.calls), [])
})

test('blank or unrecognised capture does not prove an empty native Codex composer', () => {
  for (const screen of ['', 'Tool output without a native input box']) {
    const f = fixture(screen)
    assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts), TmuxDeliveryFailed)
    assert.deepEqual(mutations(f.calls), [])
  }
})

test('a queued Codex wake above the placeholder cannot receive another routine paste', () => {
  const f = fixture(pane('Ask Codex to do anything', `› ${prompt}\n  Press up to edit queued messages`))
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, f.opts), TmuxDeliveryFailed)
  assert.deepEqual(mutations(f.calls), [])
})

test('an exact owned Codex composer with an earlier queued wake does not authorize Enter', () => {
  const f = fixture(pane(prompt, `› ${prompt}\n  Press up to edit queued messages`))
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, f.runner, { ...f.opts, submitOnly: true }), TmuxDeliveryFailed)
  assert.deepEqual(mutations(f.calls), [])
})

test('routine composer syntax distinguishes exact single/concatenated wakes from human suffixes', () => {
  const verbose = 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'
  for (const p of [prompt, verbose]) {
    assert.equal(classifyRoutineWakeComposer(pane(p).split('\n'), [prompt, verbose]), 'single')
    assert.equal(classifyRoutineWakeComposer(pane(p + p).split('\n'), [prompt, verbose]), 'duplicate')
    assert.equal(classifyRoutineWakeComposer(pane(p + ' wait, do not submit').split('\n'), [prompt, verbose]), null)
    assert.equal(classifyRoutineWakeComposer(pane('please quote ' + p).split('\n'), [prompt, verbose]), null)
  }
  const observed = pane(verbose + verbose).replace('— run workspace_my_work', '—\n  run workspace_my_work')
  assert.equal(classifyRoutineWakeComposer(observed.split('\n'), [prompt, verbose]), 'duplicate')
})

for (const change of ['binding', 'work', 'duplicate', 'busy', 'draft', 'modal', 'consumed', 'success']) {
  test(`async Codex late Enter renews durable recipient/work authority: ${change}`, async () => {
    let screen = pane()
    let buffer = ''
    let submits = 0
    let recipientChecks = 0
    let workChecks = 0
    const calls: string[][] = []
    const runner: TmuxRunner = args => {
      calls.push([...args])
      if (args[0] === 'set-buffer') buffer = args.at(-1) || ''
      if (args[0] === 'paste-buffer') screen = pane(buffer)
      if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) {
        submits++
        if (submits === 2) screen = pane('', `› ${prompt}\n• Working (1s • esc to interrupt)`)
      }
      return { status: 0, stderr: '', stdout: args[0] === 'capture-pane' ? screen
        : args.at(-1) === '#{pane_id}|#{pane_pid}' ? '%3|300'
        : args.at(-1) === '#{pane_width}:#{pane_height}' ? '120:40' : '0' }
    }
    const options = { family: 'codex', refuseSubmitWhileBusy: true, settleMs: 0, delayedRetryMs: 25,
      processLister: () => [{ pid: 300, ppid: 1, command: 'zsh' }, { pid: 301, ppid: 300, command: 'codex --no-daemon' }],
      sleeper: (ms: number) => {
        if (ms !== 25) return
        if (change === 'duplicate') screen = pane(prompt + prompt)
        if (change === 'busy') screen = pane(prompt, wrapped)
        if (change === 'draft') screen = pane(prompt + ' wait, do not submit')
        if (change === 'modal') screen = 'Allow command?\n❯ 1. Yes\n  2. No\n'
        if (change === 'consumed') screen = pane()
      },
      verifyRecipientState: async () => { recipientChecks++; return change !== 'binding' },
      verifyRetryState: async () => { workChecks++; return change !== 'work' }
    }
    if (change === 'success') {
      assert.equal((await sendTextToTargetWithEnterVerificationAsync('%3', prompt, runner, options)).status, 'delivered')
      assert.equal(submits, 2)
      assert.equal(recipientChecks, 1)
      assert.equal(workChecks, 1)
    } else {
      await assert.rejects(sendTextToTargetWithEnterVerificationAsync('%3', prompt, runner, options), TmuxDeliveryFailed)
      assert.equal(submits, 1)
    }
    assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(calls.some(c => c.includes('C-u')), false)
  })
}
