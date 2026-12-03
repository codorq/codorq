import test from 'node:test'
import assert from 'node:assert/strict'
import { sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
const prompt = 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'
const screen = (text: string) => `Worked for 1m\n\n› ${text}\n\n  GPT-6.1-Sol medium · Context 78% used\n  ? for shortcuts\n`
test('Codex swallowed submission never clears or retypes the composer', () => {
  const calls: string[][] = []
  const runner: TmuxRunner = args => {
    calls.push([...args])
    return { status: 0, stderr: '', stdout: args[0] === 'capture-pane' ? screen(prompt) : '' }
  }
  assert.throws(() => sendTextToTargetWithEnterVerification('%review-fixture', prompt, runner, {
    family: 'codex', settleMs: 0, delayedRetryMs: 0
  }), TmuxDeliveryFailed)
  assert.equal(calls.some(c => c[0] === 'send-keys' && (c.includes('C-u') || c.includes('-l'))), false)
  assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 1)
  assert.equal(calls.filter(c => c[0] === 'send-keys').length, 1)
})
