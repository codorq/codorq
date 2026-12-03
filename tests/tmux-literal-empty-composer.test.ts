import test from 'node:test'
import assert from 'node:assert/strict'
import { sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
const prompt = 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'
const screen = (text: string) => `Worked for 1m\n\n› ${text}\n\n  GPT-6.1-Sol medium · Context 78% used\n  ? for shortcuts\n`
for (const unknown of ['', 'Approve command?\n  1. Yes\n  2. No\n']) {
  test(`Codex refuses clearing or literal retyping when the post-submit composer is unproven (${JSON.stringify(unknown)})`, () => {
    let cleared = false
    let retyped = false
    let submitted = false
    let submits = 0
    const runner: TmuxRunner = args => {
      if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) { submitted = true; submits++ }
      if (args[0] === 'send-keys' && args.includes('C-u')) cleared = true
      if (args[0] === 'send-keys' && args.includes('-l')) retyped = true
      return { status: 0, stderr: '', stdout: args[0] === 'capture-pane' ? submitted ? unknown : screen(prompt) : '' }
    }
    assert.throws(() => sendTextToTargetWithEnterVerification('%review-fixture', prompt, runner, {
      family: 'codex', settleMs: 0, delayedRetryMs: 0
    }), TmuxDeliveryFailed)
    assert.equal(submits, 1, 'only the initial owned submit is allowed')
    assert.equal(cleared, false, 'native Codex never clears an unproven composer for literal fallback')
    assert.equal(retyped, false, 'a blank or unidentified dialog is not a verified empty composer')
  })
}
