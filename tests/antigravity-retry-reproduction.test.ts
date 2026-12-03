import test from 'node:test'
import assert from 'node:assert/strict'
import { sendTextToTargetWithEnterVerification, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

const prompt = 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'
const rule = '─'.repeat(60)
const frame = (busy: boolean, submitted: boolean) => [
  submitted ? `> ${prompt}` : '  Previous check-in completed.',
  busy || submitted ? '⣷  Calling MCP tool...' : '', rule,
  submitted ? '> ' : `> ${prompt}`, rule,
  `${busy || submitted ? 'esc to cancel' : ''}                 accept-edits · Gemini 3.8 Flash · medium`
].join('\n')

test('Antigravity busy-after-first Enter becomes idle during delayed observation and submits once', () => {
  let enters = 0
  let delayed = false
  const runner: TmuxRunner = args => {
    if (args[0] === 'send-keys' && (args.includes('Enter') || args.includes('C-m'))) enters++
    return { status: 0, stderr: '', stdout: args[0] === 'capture-pane'
      ? frame(enters === 1 && !delayed, enters === 2)
      : args.includes('#{pane_id}|#{pane_pid}') ? '%28|300' : '' }
  }
  const result = sendTextToTargetWithEnterVerification('%28', prompt, runner, {
    family: 'antigravity', refuseSubmitWhileBusy: true, settleMs: 1, delayedRetryMs: 1200,
    processLister: () => [{ pid: 300, ppid: 1, command: 'zsh' }, { pid: 301, ppid: 300, command: 'agy' }],
    sleeper: ms => { if (ms === 1200) delayed = true }
  })
  assert.equal(result.status, 'delivered')
  assert.equal(enters, 2)
  assert.deepEqual(result.attempts.filter(a => a.action.includes('enter')).map(a => a.action), ['initial_enter', 'delayed_enter_retry'])
})
