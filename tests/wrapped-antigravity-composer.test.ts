// Task d68295b3, from live post-restart evidence on pane %384 at f2046e93.
//
// The composer-recognition fix in b31d5553 looked for the box's closing rule within five rows of
// the prompt line. That is enough for a short wake and silently stops working once the prompt wraps
// further: a full lead-directed QA wake occupies seven rows, the closing rule falls outside the
// window, the input line is not recognised, insertion verification fails and NO submit key is ever
// sent. Production logged exactly that -- reason prompt_insertion_unverified with an attempt trail
// of only [paste, paste_verify] -- while the operator could see the whole prompt sitting in the
// composer. Note the first row: Antigravity collapses an over-long prompt to "↑ N more lines", so
// the prompt's own opening text is not even on screen to match against.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  sendTextToTargetWithEnterVerification,
  inspectPaneInput,
  TmuxDeliveryFailed,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

const RULE = '─'.repeat(56)

// Captured verbatim from %384 while the wake was stranded.
const WRAPPED_PENDING = [
  '  Standing by in Presence Mode for direct assignment',
  '  or explicit operator instruction.',
  '',
  RULE,
  '> ↑ 1 more lines',
  '  workspace_my_work, claim and immediately QA “P0:',
  '  serially integrate the submitted-turn wake repair',
  '  stack into codorq-runtime-main”',
  '  (c21f5b41-e5da-4cf3-ba53-95b2b11fdbce). Confirm the',
  '  fresh deployed process and perform the required real',
  '  idle Antigravity submitted-wake smoke without',
  '  operator c/Enter; record structured QA.',
  RULE,
  '                               Gemini 3.8 Flash · medium',
  ''
].join('\n')

const SUBMITTED = [
  '  workspace_my_work, claim and immediately QA “P0:',
  '  serially integrate the submitted-turn wake repair',
  '  stack into codorq-runtime-main”',
  '⣷  Working...',
  RULE,
  '>',
  RULE,
  'esc to cancel                  Gemini 3.8 Flash · medium',
  ''
].join('\n')

const LONG_WAKE =
  'codorq-wake: lead-directed QA — run workspace_my_work, claim and immediately QA “P0: serially ' +
  'integrate the submitted-turn wake repair stack into codorq-runtime-main” ' +
  '(c21f5b41-e5da-4cf3-ba53-95b2b11fdbce). Confirm the fresh deployed process and perform the ' +
  'required real idle Antigravity submitted-wake smoke without operator c/Enter; record structured QA.'

function captureRunner(captures: string[]): { runner: TmuxRunner; calls: string[][] } {
  const calls: string[][] = []
  let index = 0
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'capture-pane') {
      const stdout = captures[Math.min(index, captures.length - 1)]
      index++
      return { status: 0, stdout, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { runner, calls }
}

test('a wake wrapped past the old lookahead window is submitted, not stranded', () => {
  const { runner, calls } = captureRunner([WRAPPED_PENDING, SUBMITTED])
  const delivery = sendTextToTargetWithEnterVerification('%384', LONG_WAKE, runner, {
    family: 'antigravity',
    settleMs: 0
  })

  assert.equal(delivery.status, 'delivered')
  assert.ok(
    calls.some((call) => call[0] === 'send-keys' && call.includes('Enter')),
    'the submit key must be sent; production sent none and logged prompt_insertion_unverified'
  )
  assert.deepEqual(
    delivery.attempts.map((attempt) => attempt.action),
    ['paste', 'initial_enter'],
    'the trail must reach the submit step rather than stopping at paste_verify'
  )
})

test('the failure mode is reported with its attempt trail when a pane really cannot take the prompt', () => {
  // Same wrapped shape, but the pane never changes: delivery must still fail loudly, and the trail
  // must now show that submit keys WERE tried, which is what distinguishes this from the
  // insertion-side defect above.
  const { runner } = captureRunner([WRAPPED_PENDING, WRAPPED_PENDING, WRAPPED_PENDING, WRAPPED_PENDING, WRAPPED_PENDING, WRAPPED_PENDING, WRAPPED_PENDING])
  assert.throws(
    () => sendTextToTargetWithEnterVerification('%384', LONG_WAKE, runner, { family: 'antigravity', settleMs: 0 }),
    (error: unknown) => {
      if (!(error instanceof TmuxDeliveryFailed)) return false
      const actions = (error.diagnostic.attempts ?? []).map((attempt) => attempt.action)
      assert.ok(actions.includes('initial_enter'), `expected a submit attempt, saw: ${actions.join(', ')}`)
      assert.notEqual(error.diagnostic.reason, 'prompt_insertion_unverified')
      return true
    }
  )
})

test('operator typing in a wrapped composer is still refused', () => {
  // The widened recognition must not reach the wake input guard: a half-typed multi-row message
  // has to keep refusing delivery (task b811c304, finding f5cc261b).
  const typed = WRAPPED_PENDING.replace('> ↑ 1 more lines', '> half a thought the operator was still')
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane') return { status: 0, stdout: typed, stderr: '' }
    if (args[0] === 'display-message') return { status: 0, stdout: '4', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  assert.equal(inspectPaneInput('%384', runner).status, 'user_input')
})
