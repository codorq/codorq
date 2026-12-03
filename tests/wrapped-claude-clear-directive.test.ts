// Task cc318fd1, from the live 2026-09-24 18:10:17Z regression on panes %736 (74 columns) and
// %804 (61 columns).
//
// The Claude codorq-clear directive is roughly 700 characters. In a narrow pane Claude Code wraps
// it into a composer taller than the 12-row input-line scan window, counted from the bottom of the
// capture, and three status rows sit below the composer as well. The "❯" row falls outside the
// window, insertion verification finds no input line, and delivery stops at [paste, paste_verify]
// without ever sending a submit key. The stranded text then reads as operator input and every
// later wake to the pane is deferred as user_input. The shorter codorq-compact directive still fits
// in the window, which is why it kept being delivered to the same panes.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  sendTextToTargetWithEnterVerification,
  hasPendingAutomatedWakePromptInPane,
  hasStrandedRuntimeDirectiveInPane,
  inspectPaneInput,
  TmuxDeliveryFailed,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

const WIDTH = 61
const RULE = '─'.repeat(WIDTH)
// The directive exactly as it stranded live. The shipped copy is now much shorter, but the scan
// window must hold for any prompt tall enough to exceed it, so the regression keeps the live text.
const DIRECTIVE = 'codorq-clear: context at 51% and you are between tasks — persist continuation state (capture_checkpoint with activeTaskId/status/nextSteps and actorAgentId set to your CODORQ_AGENT_ID, + memory_post_status) and confirm capture_checkpoint answered perAgentCheckpoint:"written". That is your whole part: clearing the pane is the operator\'s action, not yours, so do not attempt a slash command and do not repeat the checkpoint if you have already written one for this boundary. Say in one line that you are checkpointed and waiting for the clear, then continue or idle; after the clear, re-onboard with c. Do NOT /compact: at a task boundary your conversation holds nothing that is not already durable in Codorq, and a clear costs no summary and restores no stale skill bodies.'

function wrap(text: string, width: number): string[] {
  const rows: string[] = []
  let row = ''
  for (const word of text.split(' ')) {
    if (row && row.length + 1 + word.length > width) {
      rows.push(row)
      row = word
    } else {
      row = row ? `${row} ${word}` : word
    }
  }
  if (row) rows.push(row)
  return rows
}

const FOOTER = [
  RULE,
  '   [Opus 5.5 (1M context)] 📁 codorq | 🌿 docs/sample-l…',
  '   █████░░░░░ 51% | 511K/1M | ⏱️ 112m 02s',
  '  ⏵⏵ auto mode on (shift+tab to cycle)'
]

function composer(text: string): string[] {
  return wrap(text, WIDTH - 2).map((row, index) => (index === 0 ? `❯ ${row}` : `  ${row}`))
}

const TRANSCRIPT = [
  '⏺ Nothing to claim, staying in presence mode.',
  '  - No assigned tasks and nothing ready for dev.',
  ''
]

const PENDING = [...TRANSCRIPT, RULE, ...composer(DIRECTIVE), ...FOOTER, ''].join('\n')

const SUBMITTED = [
  ...TRANSCRIPT,
  ...composer(DIRECTIVE).map((row) => row.replace(/^❯ /, '> ')),
  '',
  '✻ Checkpointing… (3s · ↓ 120 tokens)',
  RULE,
  '❯ ',
  ...FOOTER,
  ''
].join('\n')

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
    if (args[0] === 'display-message') return { status: 0, stdout: '0', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { runner, calls }
}

const submitKeys = (calls: string[][]) =>
  calls.filter((call) => call[0] === 'send-keys' && (call.includes('C-m') || call.includes('Enter')))

test('the fixture reproduces the live shape: the composer is taller than the scan window', () => {
  assert.ok(composer(DIRECTIVE).length + FOOTER.length > 12, 'the fixture must exceed the 12-row window')
})

test('a clear directive wrapped past the scan window is submitted exactly once', () => {
  const { runner, calls } = captureRunner([PENDING, SUBMITTED])
  const delivery = sendTextToTargetWithEnterVerification('%804', DIRECTIVE, runner, {
    family: 'claude',
    settleMs: 0
  })

  assert.equal(delivery.status, 'delivered')
  assert.deepEqual(delivery.attempts.map((attempt) => attempt.action), ['paste', 'initial_enter'])
  assert.equal(submitKeys(calls).length, 1, 'exactly one submit key')
})

test('a stuck wrapped directive fails after submit attempts, not as prompt_insertion_unverified', () => {
  const { runner } = captureRunner([PENDING])
  assert.throws(
    () => sendTextToTargetWithEnterVerification('%804', DIRECTIVE, runner, { family: 'claude', settleMs: 0 }),
    (error: unknown) => {
      if (!(error instanceof TmuxDeliveryFailed)) return false
      const actions = (error.diagnostic.attempts ?? []).map((attempt) => attempt.action)
      assert.ok(actions.includes('initial_enter'), `expected a submit attempt, saw: ${actions.join(', ')}`)
      assert.notEqual(error.diagnostic.reason, 'prompt_insertion_unverified')
      return true
    }
  )
})

test('a pane that never shows the paste is still refused without a submit key', () => {
  const empty = [...TRANSCRIPT, RULE, '❯ ', ...FOOTER, ''].join('\n')
  const { runner, calls } = captureRunner(['', ''])
  assert.throws(
    () => sendTextToTargetWithEnterVerification('%804', DIRECTIVE, runner, { family: 'claude', settleMs: 0 }),
    (error: unknown) => error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'prompt_insertion_unverified'
  )
  assert.equal(submitKeys(calls).length, 0, 'no submit key while insertion is unproven')
  assert.equal(inspectPaneInput('%804', captureRunner([empty]).runner).status, 'empty')
})

test('operator text wrapped past the scan window is still refused by the wake input guard', () => {
  const typed = [...TRANSCRIPT, RULE, ...composer(`I am still typing a long note to the agent. ${'more words '.repeat(60)}`), ...FOOTER, ''].join('\n')
  assert.equal(inspectPaneInput('%804', captureRunner([typed]).runner).status, 'user_input')
})

test('a stranded clear directive is named as runtime text, but not as a self-clearing pending wake', () => {
  assert.equal(hasStrandedRuntimeDirectiveInPane('%804', captureRunner([PENDING]).runner), true)
  assert.equal(hasPendingAutomatedWakePromptInPane('%804', captureRunner([PENDING]).runner), false)
  const typed = PENDING.replace('❯ codorq-clear:', '❯ my own note:')
  assert.equal(hasStrandedRuntimeDirectiveInPane('%804', captureRunner([typed]).runner), false)
})
