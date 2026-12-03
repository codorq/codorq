process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  sendTextToTargetWithEnterVerification,
  TmuxDeliveryFailed,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

const WAKE_PROMPT =
  'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'

// P0 77082f79, live on codorq:1.3: the scheduler delivered and redelivered a wake to a reachable
// idle Codex pane, the pane consumed the input, and the P0 stayed ready and unclaimed. Delivery
// was still recorded as sent, because the composer no longer held the prompt and the status line
// had redrawn - which is all the generic acknowledgement requires.
const CODEX_COMPOSER_HOLDING_WAKE = [
  '─ Worked for 1m 22s ──────────────────────────────────────────────────────',
  ' ',
  ' ',
  '› codorq-wake: automated runtime check-in (not operator-typed) — run',
  '  workspace_my_work, then resume assigned work',
  ' ',
  '  gpt-5.6-terra medium · ~/code/codorq',
  ''
].join('\n')

// Composer cleared, status line advanced, and nothing else changed: no turn was started.
const CODEX_CONSUMED_NO_TURN = [
  '─ Worked for 1m 25s ──────────────────────────────────────────────────────',
  ' ',
  ' ',
  '› Ask Codex to do anything',
  ' ',
  '  gpt-5.6-terra medium · ~/code/codorq',
  ''
].join('\n')

// A real submitted turn: Codex echoes the user message into the transcript above the composer.
const CODEX_SUBMITTED_TURN_ECHOED = [
  '─ Worked for 1m 25s ──────────────────────────────────────────────────────',
  '› codorq-wake: automated runtime check-in (not operator-typed) — run',
  '  workspace_my_work, then resume assigned work',
  ' ',
  '› Ask Codex to do anything',
  ' ',
  '  gpt-5.6-terra medium · ~/code/codorq',
  ''
].join('\n')

// The false positive finding bf812592 names: the PREVIOUS turn finished and left its status row
// on screen, the composer is cleared, and nothing was submitted. A flat scan of the capture would
// read that leftover row as proof of a turn. A wake is delivered to an idle pane, so this is
// exactly the state the rule meets in practice.
const CODEX_STALE_BUSY_ROW_ABOVE_CLEARED_COMPOSER = [
  '─ Worked for 1m 22s ──────────────────────────────────────────────────────',
  '· Running 1 shell command…',
  '  ⎿  ok',
  ' ',
  '› Ask Codex to do anything',
  ' ',
  '  gpt-5.6-terra medium · ~/code/codorq',
  ''
].join('\n')

const CODEX_BUSY = [
  '─ Worked for 1m 25s ──────────────────────────────────────────────────────',
  ' ',
  '· Thinking…',
  ' ',
  '› Ask Codex to do anything',
  ' ',
  '  gpt-5.6-terra medium · ~/code/codorq',
  ''
].join('\n')

function scriptedRunner(captures: string[]): { runner: TmuxRunner; captureCount: () => number } {
  let index = 0
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) {
      return { status: 0, stdout: '0', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      const stdout = captures[Math.min(index, captures.length - 1)]
      index++
      return { status: 0, stdout, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { runner, captureCount: () => index }
}

const fastOpts = { settleMs: 0, pasteSettleMs: 0, sleeper: () => {} }

test('a Codex pane that consumes the wake without starting a turn is not a delivery', () => {
  const { runner } = scriptedRunner([CODEX_COMPOSER_HOLDING_WAKE, CODEX_CONSUMED_NO_TURN])
  assert.throws(
    () => sendTextToTargetWithEnterVerification('%3', WAKE_PROMPT, runner, { ...fastOpts, family: 'codex' }),
    (error: unknown) => {
      assert.ok(error instanceof TmuxDeliveryFailed)
      assert.equal(error.diagnostic.reason, 'prompt_consumed_without_submitted_turn')
      return true
    }
  )
})

test('a Codex pane that echoes the wake into its transcript is a delivery', () => {
  const { runner } = scriptedRunner([CODEX_COMPOSER_HOLDING_WAKE, CODEX_SUBMITTED_TURN_ECHOED])
  const result = sendTextToTargetWithEnterVerification('%3', WAKE_PROMPT, runner, { ...fastOpts, family: 'codex' })
  assert.equal(result.status, 'delivered')
})

test('a Codex pane that goes busy after the submit is a delivery', () => {
  const { runner } = scriptedRunner([CODEX_COMPOSER_HOLDING_WAKE, CODEX_BUSY])
  const result = sendTextToTargetWithEnterVerification('%3', WAKE_PROMPT, runner, { ...fastOpts, family: 'codex' })
  assert.equal(result.status, 'delivered')
})

test('the stricter rule is scoped to Codex and leaves other families unchanged', () => {
  const { runner } = scriptedRunner([CODEX_COMPOSER_HOLDING_WAKE, CODEX_CONSUMED_NO_TURN])
  const result = sendTextToTargetWithEnterVerification('%3', WAKE_PROMPT, runner, { ...fastOpts, family: 'claude' })
  assert.equal(result.status, 'delivered')
})

test('the model string alone identifies a Codex target', () => {
  const { runner } = scriptedRunner([CODEX_COMPOSER_HOLDING_WAKE, CODEX_CONSUMED_NO_TURN])
  assert.throws(
    () => sendTextToTargetWithEnterVerification('%3', WAKE_PROMPT, runner, { ...fastOpts, model: 'gpt-5.3-codex' }),
    TmuxDeliveryFailed
  )
})

test('a stale busy row left by the previous turn does not certify a wake', () => {
  const { runner } = scriptedRunner([CODEX_COMPOSER_HOLDING_WAKE, CODEX_STALE_BUSY_ROW_ABOVE_CLEARED_COMPOSER])
  assert.throws(
    () => sendTextToTargetWithEnterVerification('%3', WAKE_PROMPT, runner, { ...fastOpts, family: 'codex' }),
    (error: unknown) => {
      assert.ok(error instanceof TmuxDeliveryFailed)
      assert.equal(error.diagnostic.reason, 'prompt_consumed_without_submitted_turn')
      return true
    }
  )
})
