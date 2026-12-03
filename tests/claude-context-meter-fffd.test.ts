import assert from 'node:assert/strict'
import test from 'node:test'
import { AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import {
  probePaneForRedrive,
  sendTextToTargetWithEnterVerification,
  TmuxDeliveryFailed,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

const RULE = '─'.repeat(62)
const FFFD_METER = ' \uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD 72.14% | 721K/1M'
const FOOTER = [' [Claude Opus] · codorq', FFFD_METER, ' ⏵⏵ auto mode on (shift+tab to cycle)']

const frame = (composer: string[], transcript = ['⏺ Prior turn ended.', ''], footer = FOOTER) =>
  [...transcript, RULE, ...composer, RULE, ...footer, ''].join('\n')

function mockedClaudeRunner(initialScreen: string) {
  let screen = initialScreen
  let buffer = ''
  const writes: string[] = []
  const runner: TmuxRunner = (args) => {
    let stdout = ''
    if (args[0] === 'capture-pane') stdout = screen
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) return { status: 0, stdout: '0', stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) stdout = 'claude'
    if (args[0] === 'set-buffer') {
      writes.push('buffer')
      buffer = args[4]
    }
    if (args[0] === 'paste-buffer') {
      writes.push('paste')
      screen = frame([`❯\u00A0${buffer}`])
    }
    if (args[0] === 'send-keys') {
      writes.push(args.at(-1) ?? 'key')
      screen = frame(['❯\u00A0'], [`> ${buffer}`, '✻ Working…'])
    }
    return { status: 0, stdout, stderr: '' }
  }
  return {
    runner,
    writes,
    get screen() { return screen }
  }
}

test('probePaneForRedrive classifies empty, exact_prompt, occupied, busy, modal, and footer-shaped-in-composer frames with U+FFFD meter', () => {
  const emptyScreen = frame(['❯\u00A0'])
  assert.deepEqual(
    probePaneForRedrive('%12', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: emptyScreen, stderr: '' }), { claudeComposer: true }),
    { readable: true, composer: 'empty', busy: false, modal: false, userInput: false }
  )

  const exactScreen = frame([`❯\u00A0${AUTOMATED_WAKE_PROMPT}`])
  assert.deepEqual(
    probePaneForRedrive('%12', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: exactScreen, stderr: '' }), { claudeComposer: true }),
    { readable: true, composer: 'exact_prompt', busy: false, modal: false, userInput: false }
  )

  const occupiedScreen = frame(['❯\u00A0unfinished operator draft'])
  assert.deepEqual(
    probePaneForRedrive('%12', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: occupiedScreen, stderr: '' }), { claudeComposer: true }),
    { readable: true, composer: 'other_content', busy: false, modal: false, userInput: true }
  )

  const busyAboveScreen = frame(['❯\u00A0'], ['✻ Working…'])
  assert.deepEqual(
    probePaneForRedrive('%12', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: busyAboveScreen, stderr: '' }), { claudeComposer: true }),
    { readable: true, composer: 'empty', busy: true, modal: false, userInput: false }
  )

  const busyFooterScreen = frame(['❯\u00A0'], ['⏺ Turn running'], [' [Claude Opus] · codorq', FFFD_METER, ' ⏵⏵ auto mode on · esc to interrupt'])
  assert.deepEqual(
    probePaneForRedrive('%12', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: busyFooterScreen, stderr: '' }), { claudeComposer: true }),
    { readable: true, composer: 'empty', busy: true, modal: false, userInput: false }
  )

  const modalScreen = frame(['❯ 1. Yes', '  2. No'], ['Do you want to proceed?'])
  assert.deepEqual(
    probePaneForRedrive('%12', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: modalScreen, stderr: '' }), { claudeComposer: true }),
    { readable: true, composer: 'other_content', busy: false, modal: true, userInput: true }
  )

  const footerInComposerInline = frame([`❯\u00A0${FFFD_METER.trim()}`])
  assert.deepEqual(
    probePaneForRedrive('%12', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: footerInComposerInline, stderr: '' }), { claudeComposer: true }),
    { readable: true, composer: 'other_content', busy: false, modal: false, userInput: true }
  )

  const footerInComposerContinuation = frame(['❯\u00A0', `  ${FFFD_METER.trim()}`])
  assert.deepEqual(
    probePaneForRedrive('%12', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: footerInComposerContinuation, stderr: '' }), { claudeComposer: true }),
    { readable: true, composer: 'other_content', busy: false, modal: false, userInput: true }
  )

  const timedFooterScreen = frame(['❯\u00A0'], ['⏺ Prior turn ended.', ''], [' [Claude Opus] · codorq', ' \uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD 72.14% | 721K/1M | ⏱️ 112m 02s   '])
  assert.deepEqual(
    probePaneForRedrive('%12', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: timedFooterScreen, stderr: '' }), { claudeComposer: true }),
    { readable: true, composer: 'empty', busy: false, modal: false, userInput: false }
  )

  const ambiguousFooterScreen = frame(['❯\u00A0'], ['⏺ Prior turn ended.', ''], [' [Claude Opus] · codorq', ' \uFFFD\uFFFD\uFFFD corrupted'])
  assert.deepEqual(
    probePaneForRedrive('%12', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: ambiguousFooterScreen, stderr: '' }), { claudeComposer: true }),
    { readable: false }
  )

  const suffixProseFooterScreen = frame(['❯\u00A0'], ['⏺ Prior turn ended.', ''], [' [Claude Opus] · codorq', ' \uFFFD\uFFFD\uFFFD 72.14% | 721K/1M unexpected suffix'])
  assert.deepEqual(
    probePaneForRedrive('%12', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: suffixProseFooterScreen, stderr: '' }), { claudeComposer: true }),
    { readable: false }
  )
})

test('routine wake and compact checkpoint submission succeed on idle Claude frame with U+FFFD meter and refuse protected frames', () => {
  const wakePane = mockedClaudeRunner(frame(['❯\u00A0']))
  sendTextToTargetWithEnterVerification('%12', AUTOMATED_WAKE_PROMPT, wakePane.runner, {
    family: 'claude',
    claudeRoutineWake: {},
    refuseSubmitWhileBusy: true,
    settleMs: 0
  })
  assert.deepEqual(wakePane.writes, ['buffer', 'paste', 'C-m'])

  const checkpointPrompt = 'codorq-context: run /compact now'
  const checkpointPane = mockedClaudeRunner(frame(['❯\u00A0']))
  sendTextToTargetWithEnterVerification('%12', checkpointPrompt, checkpointPane.runner, {
    family: 'claude',
    claudeCheckpointInstruction: true,
    refuseSubmitWhileBusy: true,
    settleMs: 0
  })
  assert.deepEqual(checkpointPane.writes, ['buffer', 'paste', 'C-m'])

  const footerInComposerPane = mockedClaudeRunner(frame([`❯\u00A0${FFFD_METER.trim()}`]))
  assert.throws(() => sendTextToTargetWithEnterVerification('%12', AUTOMATED_WAKE_PROMPT, footerInComposerPane.runner, {
    family: 'claude',
    claudeRoutineWake: {},
    refuseSubmitWhileBusy: true,
    settleMs: 0
  }), (error: unknown) => error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'target_claude_composer_occupied')
  assert.deepEqual(footerInComposerPane.writes, [])

  const suffixProsePane = mockedClaudeRunner(frame(['❯\u00A0'], ['⏺ Prior turn ended.', ''], [' [Claude Opus] · codorq', ' \uFFFD\uFFFD\uFFFD 72.14% | 721K/1M unexpected suffix']))
  assert.throws(() => sendTextToTargetWithEnterVerification('%12', AUTOMATED_WAKE_PROMPT, suffixProsePane.runner, {
    family: 'claude',
    claudeRoutineWake: {},
    refuseSubmitWhileBusy: true,
    settleMs: 0
  }), (error: unknown) => error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'target_claude_composer_unverified')
  assert.deepEqual(suffixProsePane.writes, [])
})
