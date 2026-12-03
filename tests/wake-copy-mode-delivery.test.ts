process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isPaneInCopyMode,
  sendTextToTargetWithEnterVerification,
  TmuxDeliveryFailed,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

const WAKE_PROMPT =
  'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'

// Captured live from a Codex 0.149.0 pane held in tmux copy-mode: the pasted wake reached the
// composer, but C-m, Enter, the delayed retry and the literal retype were all consumed by
// copy-mode, so the prompt stayed unsubmitted until the operator pressed a key (task 239e0d0d).
const CODEX_COPY_MODE_PENDING_CAPTURE = [
  '─ Worked for 1m 22s ──────────────────────────────────────────────────────',
  ' ',
  ' ',
  '› codorq-wake: automated runtime check-in (not operator-typed) — run',
  '  workspace_my_work, then resume assigned work',
  ' ',
  '  gpt-5.6-terra medium · ~/code/codorq',
  ''
].join('\n')

const CODEX_IDLE_CAPTURE = [
  '─ Worked for 1m 22s ──────────────────────────────────────────────────────',
  ' ',
  ' ',
  '› Ask Codex to do anything',
  ' ',
  '  gpt-5.6-terra medium · ~/code/codorq',
  ''
].join('\n')

// The pane after a submitted turn: changed, non-empty, and no longer holding the prompt in the
// composer, which is what the submission acknowledgement looks for.
const CODEX_WORKING_CAPTURE = [
  '\u2500 Working ' + '\u2500'.repeat(60),
  ' ',
  '\u203a Ask Codex to do anything',
  ' ',
  '  gpt-5.6-terra medium \u00b7 ~/code/codorq',
  ''
].join('\n')

interface CopyModeRunnerOptions {
  inCopyMode: boolean
  cancelLeavesCopyMode?: boolean
  captures: string[]
  /**
   * Model the pane actually receiving the paste, instead of replaying a fixed capture list.
   *
   * A delivery needs two distinguishable pane states: the prompt sitting in the composer
   * (insertion evidence) and a CHANGED pane afterwards (submission acknowledgement). A single
   * unchanging capture can be neither, so the two success-path tests failed with
   * prompt_still_pending_after_enter_retry against behaviour that is working correctly.
   * The refusal tests keep the fixed-capture behaviour, which is what they are about.
   */
  modelPaste?: boolean
}

function copyModeRunner(opts: CopyModeRunnerOptions): { runner: TmuxRunner; calls: string[][] } {
  const calls: string[][] = []
  let inCopyMode = opts.inCopyMode
  let captureIndex = 0
  let pasted = false
  let submitted = false
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (opts.modelPaste && args[0] === 'paste-buffer') pasted = true
    if (opts.modelPaste && args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) submitted = true
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) {
      return { status: 0, stdout: inCopyMode ? '1' : '0', stderr: '' }
    }
    if (args[0] === 'send-keys' && args.includes('-X') && args.includes('cancel')) {
      if (opts.cancelLeavesCopyMode !== false) inCopyMode = false
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      if (opts.modelPaste) {
        if (submitted) return { status: 0, stdout: CODEX_WORKING_CAPTURE, stderr: '' }
        if (pasted) return { status: 0, stdout: CODEX_COPY_MODE_PENDING_CAPTURE, stderr: '' }
        return { status: 0, stdout: CODEX_IDLE_CAPTURE, stderr: '' }
      }
      const stdout = opts.captures[Math.min(captureIndex, opts.captures.length - 1)]
      captureIndex++
      return { status: 0, stdout, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { runner, calls }
}

test('isPaneInCopyMode reads the tmux pane_in_mode flag', () => {
  const { runner } = copyModeRunner({ inCopyMode: true, captures: [CODEX_IDLE_CAPTURE] })
  assert.equal(isPaneInCopyMode('%1', runner), true)

  const { runner: idleRunner } = copyModeRunner({ inCopyMode: false, captures: [CODEX_IDLE_CAPTURE] })
  assert.equal(isPaneInCopyMode('%1', idleRunner), false)
})

test('delivery into a pane stuck in copy-mode refuses without typing anything', () => {
  const { runner, calls } = copyModeRunner({
    inCopyMode: true,
    cancelLeavesCopyMode: false,
    captures: [CODEX_COPY_MODE_PENDING_CAPTURE]
  })

  assert.throws(
    () => sendTextToTargetWithEnterVerification('%1', WAKE_PROMPT, runner, { settleMs: 0 }),
    (err: unknown) =>
      err instanceof TmuxDeliveryFailed &&
      err.diagnostic.reason === 'target_in_copy_mode' &&
      err.diagnostic.attempts?.at(-1)?.action === 'copy_mode_cancel'
  )

  assert.equal(calls.filter((c) => c[0] === 'set-buffer').length, 0, 'no text may be pasted into a pane that cannot submit it')
  assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0)
  assert.equal(
    calls.filter((c) => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length,
    0,
    'submit keys are pointless while copy-mode swallows them'
  )
})

test('delivery leaves copy-mode first and then submits normally', () => {
  const { runner, calls } = copyModeRunner({ inCopyMode: true, captures: [CODEX_IDLE_CAPTURE], modelPaste: true })

  const delivery = sendTextToTargetWithEnterVerification('%1', WAKE_PROMPT, runner, { settleMs: 0 })

  assert.equal(delivery.status, 'delivered')
  assert.deepEqual(delivery.attempts[0], { action: 'copy_mode_cancel', key: 'cancel', pendingAfter: false })
  const cancelIndex = calls.findIndex((c) => c[0] === 'send-keys' && c.includes('-X') && c.includes('cancel'))
  const pasteIndex = calls.findIndex((c) => c[0] === 'paste-buffer')
  assert.ok(cancelIndex >= 0 && pasteIndex > cancelIndex, 'copy-mode must be cancelled before the paste')
})

test('delivery to a normal pane does not touch copy-mode', () => {
  const { runner, calls } = copyModeRunner({ inCopyMode: false, captures: [CODEX_IDLE_CAPTURE], modelPaste: true })

  const delivery = sendTextToTargetWithEnterVerification('%1', WAKE_PROMPT, runner, { settleMs: 0 })

  assert.equal(delivery.status, 'delivered')
  // The first recorded attempt is the paste, not the Enter: delivery verifies insertion before
  // it submits, so `initial_enter` stopped being first when that step was added. What this test
  // is actually about is untouched and still asserted below -- a normal pane gets no copy-mode
  // cancel, neither as a recorded attempt nor as a tmux call.
  assert.equal(delivery.attempts[0].action, 'paste')
  assert.equal(delivery.attempts.filter((a) => a.action === 'copy_mode_cancel').length, 0)
  assert.equal(calls.filter((c) => c.includes('-X') && c.includes('cancel')).length, 0)
})

test('a pane that enters copy-mode mid-delivery is reported as copy-mode, not a stuck prompt', () => {
  const calls: string[][] = []
  let captureIndex = 0
  // Copy-mode is entered after the paste, so the guard above passes and every submit key is then
  // swallowed: the failure must name copy-mode rather than blaming the prompt or the agent.
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) {
      return { status: 0, stdout: captureIndex === 0 ? '0' : '1', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      captureIndex++
      return { status: 0, stdout: CODEX_COPY_MODE_PENDING_CAPTURE, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  assert.throws(
    () => sendTextToTargetWithEnterVerification('%1', WAKE_PROMPT, runner, { settleMs: 0 }),
    (err: unknown) => err instanceof TmuxDeliveryFailed && err.diagnostic.reason === 'target_in_copy_mode'
  )
})
