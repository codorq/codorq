import assert from 'node:assert/strict'
import test from 'node:test'
import { sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

const RULE = '─'.repeat(62)
const FOOTER = [' [Claude Opus] · codorq', ' ███░░░░ 38% | 380K/1M', ' ⏵⏵ auto mode on (shift+tab to cycle)']
const frame = (composer: string[], transcript = ['⏺ Prior turn ended.', '']) =>
  [...transcript, RULE, ...composer, RULE, ...FOOTER, ''].join('\n')

function createClaudePane(prompt: string, postEnterFrames: string[]) {
  let screen = frame(['❯ '])
  let enterCount = 0
  let postEnterIndex = 0
  const runner: TmuxRunner = args => {
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) return { status: 0, stdout: '0', stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_width}')) return { status: 0, stdout: '62', stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude', stderr: '' }
    if (args[0] === 'paste-buffer') {
      screen = frame([`❯ ${prompt}`])
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'send-keys') {
      enterCount += 1
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      if (enterCount >= 1) {
        const next = postEnterFrames[Math.min(postEnterIndex, postEnterFrames.length - 1)]!
        postEnterIndex += 1
        return { status: 0, stdout: next, stderr: '' }
      }
      return { status: 0, stdout: screen, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { runner, getEnterCount: () => enterCount }
}

const deliver = (runner: TmuxRunner, prompt: string) =>
  sendTextToTargetWithEnterVerification('%42', prompt, runner, {
    family: 'claude',
    claudeRoutineWake: {},
    refuseSubmitWhileBusy: true,
    settleMs: 0,
    delayedRetryMs: 1
  })

test('Claude prompt remaining in settled composer after transient busy_row fails closed with delayed_verify instead of delivered', () => {
  const prompt = 'codorq-wake: check-in'
  const pane = createClaudePane(prompt, [
    // initial_enter capture sees a transient empty composer + busy row
    frame(['❯ '], ['⏺ Prior turn ended.', '✳ Thinking…', '']),
    // delayed_verify capture sees the settled composer still holding the unsubmitted prompt
    frame([`❯ ${prompt}`])
  ])

  let caught: unknown
  try {
    deliver(pane.runner, prompt)
  } catch (error) {
    caught = error
  }

  assert.ok(caught instanceof TmuxDeliveryFailed, 'must not record delivered when settled composer holds the unsubmitted prompt')
  assert.equal(caught.diagnostic.reason, 'prompt_still_pending_after_enter_retry')
  assert.equal(pane.getEnterCount(), 1, 'preserves the one-Enter invariant')
  assert.deepEqual(
    caught.diagnostic.attempts?.map(a => ({ action: a.action, pendingAfter: a.pendingAfter, branch: a.acknowledgementBranch })),
    [
      { action: 'paste', pendingAfter: false, branch: undefined },
      { action: 'initial_enter', pendingAfter: true, branch: 'busy_row' },
      { action: 'delayed_verify', pendingAfter: true, branch: undefined }
    ]
  )
})

test('Claude submission acknowledged by busy_row delivers after delayed_verify confirms busy_row', () => {
  const prompt = 'codorq-wake: check-in'
  const pane = createClaudePane(prompt, [
    frame(['❯ '], ['⏺ Prior turn ended.', '✳ Thinking…', '']),
    frame(['❯ '], ['⏺ Prior turn ended.', '✳ Working…', ''])
  ])

  const result = deliver(pane.runner, prompt)
  assert.equal(result.status, 'delivered')
  assert.equal(pane.getEnterCount(), 1)
  assert.deepEqual(
    result.attempts.map(a => ({ action: a.action, pendingAfter: a.pendingAfter, branch: a.acknowledgementBranch })),
    [
      { action: 'paste', pendingAfter: false, branch: undefined },
      { action: 'initial_enter', pendingAfter: true, branch: 'busy_row' },
      { action: 'delayed_verify', pendingAfter: false, branch: 'busy_row' }
    ]
  )
})

test('Claude fast turn that finishes before delayed_verify still delivers when initial_enter saw busy_row and composer stays empty', () => {
  const prompt = 'codorq-wake: check-in'
  const pane = createClaudePane(prompt, [
    frame(['❯ '], ['⏺ Prior turn ended.', '✳ Thinking…', '']),
    frame(['❯ '], ['⏺ Prior turn ended.', ''])
  ])

  const result = deliver(pane.runner, prompt)
  assert.equal(result.status, 'delivered')
  assert.equal(pane.getEnterCount(), 1)
  assert.deepEqual(
    result.attempts.map(a => ({ action: a.action, pendingAfter: a.pendingAfter, branch: a.acknowledgementBranch })),
    [
      { action: 'paste', pendingAfter: false, branch: undefined },
      { action: 'initial_enter', pendingAfter: true, branch: 'busy_row' },
      { action: 'delayed_verify', pendingAfter: false, branch: 'busy_row' }
    ]
  )
})

test('Claude submission with immediate transcript echo delivers on initial_enter without waiting for delayed_verify', () => {
  const prompt = 'codorq-wake: check-in'
  const pane = createClaudePane(prompt, [
    frame(['❯ '], ['⏺ Prior turn ended.', `> ${prompt}`, ''])
  ])

  const result = deliver(pane.runner, prompt)
  assert.equal(result.status, 'delivered')
  assert.equal(pane.getEnterCount(), 1)
  assert.deepEqual(
    result.attempts.map(a => ({ action: a.action, pendingAfter: a.pendingAfter, branch: a.acknowledgementBranch })),
    [
      { action: 'paste', pendingAfter: false, branch: undefined },
      { action: 'initial_enter', pendingAfter: false, branch: 'echo' }
    ]
  )
})

test('Claude submission showing both echo and busy_row classifies as echo and delivers without blocking for delayed_verify', () => {
  const prompt = 'codorq-wake: check-in'
  const pane = createClaudePane(prompt, [
    frame(['❯ '], ['⏺ Prior turn ended.', `> ${prompt}`, '✳ Working…', ''])
  ])

  const result = deliver(pane.runner, prompt)
  assert.equal(result.status, 'delivered')
  assert.equal(pane.getEnterCount(), 1)
  assert.deepEqual(
    result.attempts.map(a => ({ action: a.action, pendingAfter: a.pendingAfter, branch: a.acknowledgementBranch })),
    [
      { action: 'paste', pendingAfter: false, branch: undefined },
      { action: 'initial_enter', pendingAfter: false, branch: 'echo' }
    ]
  )
})

test('a labeled Claude composer verifies a new busy row after Enter without a second write', () => {
  const prompt = 'codorq-wake: check-in'
  const busy = frame(['❯ '], ['✳ Thinking…', ''])
  const pane = createClaudePane(prompt, [busy, busy])
  const runner: TmuxRunner = args => {
    const result = pane.runner(args)
    return args[0] === 'capture-pane'
      ? { ...result, stdout: result.stdout.replace(RULE, '──── session A ' + '─'.repeat(47)) }
      : result
  }
  const result = deliver(runner, prompt)
  assert.equal(result.status, 'delivered')
  assert.equal(pane.getEnterCount(), 1)
  assert.equal(result.attempts.at(-1)?.action, 'delayed_verify')
  assert.equal(result.attempts.at(-1)?.acknowledgementBranch, 'busy_row')
})
