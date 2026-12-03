import assert from 'node:assert/strict'
import test from 'node:test'
import { AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import { extractClaudePaneWidth } from '../src/core/claude-wake-prompt.js'
import {
  probePaneForRedrive,
  sendTextToTargetWithEnterVerification,
  TmuxDeliveryFailed,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

// Task caf8a25c: a narrow Claude Code pane running Fable shows "[Fable 5.2]" in its model row.
// The footer allowlist named only Claude, Opus, Sonnet and Haiku, so an empty composer was
// unverifiable and every wake and compact instruction was refused before paste.
const RULE = '─'.repeat(36)
const fableFooter = (model = '[Fable 5.2]') => [` ${model} · codorq`, ' ███████░░░ 72%', ' ⏵⏵ auto mode on']

const frame = (composer: string[], transcript = ['⏺ Prior turn ended.', ''], footer = fableFooter()) =>
  [...transcript, RULE, ...composer, RULE, ...footer, ''].join('\n')

const probe = (screen: string) =>
  probePaneForRedrive('%127', AUTOMATED_WAKE_PROMPT, () => ({ status: 0, stdout: screen, stderr: '' }), { claudeComposer: true })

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
      screen = frame([`❯ ${buffer}`])
    }
    if (args[0] === 'send-keys') {
      writes.push(args.at(-1) ?? 'key')
      screen = frame(['❯ '], [`> ${buffer}`, '✻ Working…'])
    }
    return { status: 0, stdout, stderr: '' }
  }
  return { runner, writes }
}

test('an empty narrow Claude composer above a Fable model row is readable and empty', () => {
  assert.deepEqual(probe(frame(['❯ '])), { readable: true, composer: 'empty', busy: false, modal: false, userInput: false })
})

test('the Fable footer keeps the input, busy and modal guards', () => {
  assert.deepEqual(probe(frame(['❯ unfinished operator draft'])),
    { readable: true, composer: 'other_content', busy: false, modal: false, userInput: true })
  assert.deepEqual(probe(frame(['❯ '], ['✻ Working…'])),
    { readable: true, composer: 'empty', busy: true, modal: false, userInput: false })
  assert.deepEqual(probe(frame(['❯ '], ['⏺ Turn running'], [' [Fable 5.2] · codorq', ' ███████░░░ 72%', ' ⏵⏵ auto mode on · esc to interrupt'])),
    { readable: true, composer: 'empty', busy: true, modal: false, userInput: false })
  assert.deepEqual(probe(frame(['❯ 1. Yes', '  2. No'], ['Do you want to proceed?'])),
    { readable: true, composer: 'other_content', busy: false, modal: true, userInput: true })
})

test('unknown model labels and incomplete composer structures still fail closed', () => {
  assert.deepEqual(probe(frame(['❯ '], undefined, fableFooter('[Fabled 5.2]'))), { readable: false })
  assert.deepEqual(probe(frame(['❯ '], undefined, fableFooter('[Unknown 1.0]'))), { readable: false })
  assert.deepEqual(probe(frame(['❯ '], undefined, fableFooter('Fable 5.2'))), { readable: false })
  const noClosingRule = ['⏺ Prior turn ended.', '', RULE, '❯ ', ...fableFooter(), ''].join('\n')
  assert.deepEqual(probe(noClosingRule), { readable: false })
  assert.deepEqual(probe(frame(['   '])), { readable: false })
})

test('the pane-width fallback reads a Fable composer frame and refuses an unknown footer', () => {
  assert.equal(extractClaudePaneWidth('', frame(['❯ ']).split('\n')), 36)
  assert.equal(extractClaudePaneWidth('', frame(['❯ '], undefined, fableFooter('[Unknown 1.0]')).split('\n')), undefined)
})

test('routine wake and compact instruction deliver into an idle Fable pane and refuse an occupied one', () => {
  const wakePane = mockedClaudeRunner(frame(['❯ ']))
  sendTextToTargetWithEnterVerification('%127', AUTOMATED_WAKE_PROMPT, wakePane.runner, {
    family: 'claude',
    claudeRoutineWake: {},
    refuseSubmitWhileBusy: true,
    settleMs: 0
  })
  assert.deepEqual(wakePane.writes, ['buffer', 'paste', 'C-m'])

  const checkpointPane = mockedClaudeRunner(frame(['❯ ']))
  sendTextToTargetWithEnterVerification('%127', 'codorq-context: run /compact now', checkpointPane.runner, {
    family: 'claude',
    claudeCheckpointInstruction: true,
    refuseSubmitWhileBusy: true,
    settleMs: 0
  })
  assert.deepEqual(checkpointPane.writes, ['buffer', 'paste', 'C-m'])

  const occupiedPane = mockedClaudeRunner(frame(['❯ operator draft']))
  assert.throws(() => sendTextToTargetWithEnterVerification('%127', AUTOMATED_WAKE_PROMPT, occupiedPane.runner, {
    family: 'claude',
    claudeRoutineWake: {},
    refuseSubmitWhileBusy: true,
    settleMs: 0
  }), (error: unknown) => error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'target_claude_composer_occupied')
  assert.deepEqual(occupiedPane.writes, [])

  const unknownPane = mockedClaudeRunner(frame(['❯ '], undefined, fableFooter('[Unknown 1.0]')))
  assert.throws(() => sendTextToTargetWithEnterVerification('%127', AUTOMATED_WAKE_PROMPT, unknownPane.runner, {
    family: 'claude',
    claudeRoutineWake: {},
    refuseSubmitWhileBusy: true,
    settleMs: 0
  }), (error: unknown) => error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'target_claude_composer_unverified')
  assert.deepEqual(unknownPane.writes, [])
})
