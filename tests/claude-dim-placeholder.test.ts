import assert from 'node:assert/strict'
import test from 'node:test'
import { AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import {
  probePaneForRedrive,
  sendTextToTargetWithEnterVerification,
  TmuxDeliveryFailed,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'
import { namespacedPaneId } from './support/pane-ids.js'

const PANE = namespacedPaneId(7201)
const RULE = '─'.repeat(120)

// Verbatim styled capture from .evidence/claude-codorq-runtime-728/71dff89c/placeholder-probe/claude-idle-pane-styled.txt
const CLAUDE_IDLE_WITH_DIM_PLACEHOLDER = [
  "\u001b[38;5;174m ▐\u001b[48;5;16m▛███▛█\u001b[39m\u001b[49m   \u001b[1mClaude\u001b[0m \u001b[1mCode\u001b[0m \u001b[38;5;246mv2.1.330\u001b[39m",
  "\u001b[38;5;174m▝▜\u001b[48;5;16m█████\u001b[49m█▀\u001b[39m  \u001b[38;5;246mOpus\u001b[39m \u001b[38;5;246m5.5\u001b[39m \u001b[38;5;246m·\u001b[39m \u001b[38;5;246mClaude\u001b[39m \u001b[38;5;246mTeam\u001b[39m",
  "\u001b[38;5;174m ▝▝\u001b[39m   \u001b[38;5;174m▝▝\u001b[39m   \u001b[38;5;246m~/.codorq-wake-canary-home/workspace\u001b[39m",
  "",
  "",
  "\u001b[38;5;244m────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
  "\u001b[39m❯\u00a0\u001b[2mTry\u001b[0m \u001b[2m\"fix\u001b[0m \u001b[2mtypecheck\u001b[0m \u001b[2merrors\"\u001b[0m",
  "\u001b[38;5;244m────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
  "\u001b[39m  \u001b[38;5;220m⏵⏵\u001b[39m \u001b[38;5;220mauto\u001b[39m \u001b[38;5;220mmode\u001b[39m \u001b[38;5;220mon\u001b[38;5;246m (shift+tab to cycle)\u001b[39m",
  "                                                                                                              \u001b[38;5;246m0 tokens\u001b[39m",
  "                  \u001b[38;5;246mtmux\u001b[39m \u001b[38;5;246mfocus-events\u001b[39m \u001b[38;5;246moff\u001b[39m \u001b[38;5;246m·\u001b[39m \u001b[38;5;246madd\u001b[39m \u001b[38;5;246m'set\u001b[39m \u001b[38;5;246m-g\u001b[39m \u001b[38;5;246mfocus-events\u001b[39m \u001b[38;5;246mon'\u001b[39m \u001b[38;5;246mto\u001b[39m \u001b[38;5;246m~/.tmux.conf\u001b[39m \u001b[38;5;246mand\u001b[39m \u001b[38;5;246mreattach\u001b[39m \u001b[38;5;246mfor\u001b[39m \u001b[38;5;246mfocus\u001b[39m \u001b[38;5;246mtracking\u001b[39m",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  ""
].join('\n')

function claudePaneRunner(initialScreen: string, styled = true) {
  let screen = initialScreen
  let buffer = ''
  const writes: string[] = []
  const runner: TmuxRunner = args => {
    if (args[0] === 'capture-pane') {
      if (args.includes('-e') && !styled) return { status: 1, stdout: '', stderr: 'no styled capture' }
      return { status: 0, stdout: screen, stderr: '' }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) return { status: 0, stdout: '0', stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_width}')) return { status: 0, stdout: '120', stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude', stderr: '' }
    if (args[0] === 'set-buffer') {
      writes.push('buffer')
      buffer = args[4]
    }
    if (args[0] === 'paste-buffer') {
      writes.push('paste')
      screen = [
        '⏺ Prior turn ended.',
        '',
        RULE,
        `❯\u00a0${buffer}`,
        RULE,
        '   ⏵⏵ auto mode on (shift+tab to cycle)'
      ].join('\n')
    }
    if (args[0] === 'send-keys') {
      writes.push(args.at(-1) ?? 'key')
      screen = [
        `> ${buffer}`,
        '✻ Working…',
        '',
        CLAUDE_IDLE_WITH_DIM_PLACEHOLDER
      ].join('\n')
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { runner, writes }
}

test('a Claude composer with only an all-dim (SGR 2) placeholder is classified empty and receives the routine wake', () => {
  const probe = probePaneForRedrive(PANE, AUTOMATED_WAKE_PROMPT, claudePaneRunner(CLAUDE_IDLE_WITH_DIM_PLACEHOLDER).runner, { claudeComposer: true })
  assert.equal(probe.readable, true)
  assert.equal(probe.composer, 'empty')
  assert.equal(probe.userInput, false)
  assert.equal(probe.busy, false)

  const pane = claudePaneRunner(CLAUDE_IDLE_WITH_DIM_PLACEHOLDER)
  const receipt = sendTextToTargetWithEnterVerification(PANE, AUTOMATED_WAKE_PROMPT, pane.runner, {
    family: 'claude', claudeRoutineWake: {}, refuseSubmitWhileBusy: true, settleMs: 0
  })
  assert.equal(receipt.status, 'delivered')
  assert.deepEqual(pane.writes, ['buffer', 'paste', 'C-m'])
})

test('any non-dim character on the Claude composer row stays occupied and is never cleared or submitted', () => {
  const typedAfterPlaceholder = CLAUDE_IDLE_WITH_DIM_PLACEHOLDER.replace(
    '\x1b[39m❯\u00a0\x1b[2mTry\x1b[0m \x1b[2m"fix\x1b[0m \x1b[2mtypecheck\x1b[0m \x1b[2merrors"\x1b[0m',
    '\x1b[39m❯\u00a0\x1b[2mTry\x1b[0m \x1b[2m"fix\x1b[0m \x1b[2mtypecheck\x1b[0m \x1b[2merrors"\x1b[0m\x1b[39m draft'
  )
  const typedInsteadOfPlaceholder = CLAUDE_IDLE_WITH_DIM_PLACEHOLDER.replace(
    '\x1b[39m❯\u00a0\x1b[2mTry\x1b[0m \x1b[2m"fix\x1b[0m \x1b[2mtypecheck\x1b[0m \x1b[2merrors"\x1b[0m',
    '\x1b[39m❯\u00a0check status'
  )
  const truecolorTypedText = CLAUDE_IDLE_WITH_DIM_PLACEHOLDER.replace(
    '\x1b[39m❯\u00a0\x1b[2mTry\x1b[0m \x1b[2m"fix\x1b[0m \x1b[2mtypecheck\x1b[0m \x1b[2merrors"\x1b[0m',
    '\x1b[39m❯\u00a0\x1b[38;2;120;200;80mcheck status\x1b[39m'
  )
  const truecolorColonTypedText = CLAUDE_IDLE_WITH_DIM_PLACEHOLDER.replace(
    '\x1b[39m❯\u00a0\x1b[2mTry\x1b[0m \x1b[2m"fix\x1b[0m \x1b[2mtypecheck\x1b[0m \x1b[2merrors"\x1b[0m',
    '\x1b[39m❯\u00a0\x1b[38:2:120:200:80mcheck status\x1b[39m'
  )
  const palette256Color2TypedText = CLAUDE_IDLE_WITH_DIM_PLACEHOLDER.replace(
    '\x1b[39m❯\u00a0\x1b[2mTry\x1b[0m \x1b[2m"fix\x1b[0m \x1b[2mtypecheck\x1b[0m \x1b[2merrors"\x1b[0m',
    '\x1b[39m❯\u00a0\x1b[38;5;2mcheck status\x1b[39m'
  )
  const palette256ColonColor2TypedText = CLAUDE_IDLE_WITH_DIM_PLACEHOLDER.replace(
    '\x1b[39m❯\u00a0\x1b[2mTry\x1b[0m \x1b[2m"fix\x1b[0m \x1b[2mtypecheck\x1b[0m \x1b[2merrors"\x1b[0m',
    '\x1b[39m❯\u00a0\x1b[38:5:2mcheck status\x1b[39m'
  )
  const backgroundAndUnderlineExtendedColor2TypedText = CLAUDE_IDLE_WITH_DIM_PLACEHOLDER.replace(
    '\x1b[39m❯\u00a0\x1b[2mTry\x1b[0m \x1b[2m"fix\x1b[0m \x1b[2mtypecheck\x1b[0m \x1b[2merrors"\x1b[0m',
    '\x1b[39m❯\u00a0\x1b[48;5;2;58;2;10;20;30mcheck status\x1b[0m'
  )
  const unstyledFallback = CLAUDE_IDLE_WITH_DIM_PLACEHOLDER.replace(/\x1b\[[0-9;]*m/g, '')

  for (const [label, screen, styled] of [
    ['typedAfterPlaceholder', typedAfterPlaceholder, true],
    ['typedInsteadOfPlaceholder', typedInsteadOfPlaceholder, true],
    ['truecolorTypedText', truecolorTypedText, true],
    ['truecolorColonTypedText', truecolorColonTypedText, true],
    ['palette256Color2TypedText', palette256Color2TypedText, true],
    ['palette256ColonColor2TypedText', palette256ColonColor2TypedText, true],
    ['backgroundAndUnderlineExtendedColor2TypedText', backgroundAndUnderlineExtendedColor2TypedText, true],
    ['unstyledFallback', unstyledFallback, false]
  ] as const) {
    const pane = claudePaneRunner(screen, styled)
    const probe = probePaneForRedrive(PANE, AUTOMATED_WAKE_PROMPT, pane.runner, { claudeComposer: true })
    assert.equal(probe.readable, true, label)
    if (!probe.readable) continue
    assert.equal(probe.composer, 'other_content', label)
    assert.equal(probe.userInput, true, label)
    assert.throws(
      () => sendTextToTargetWithEnterVerification(PANE, AUTOMATED_WAKE_PROMPT, pane.runner, {
        family: 'claude', claudeRoutineWake: {}, refuseSubmitWhileBusy: true, settleMs: 0
      }),
      err => err instanceof TmuxDeliveryFailed && err.diagnostic.reason === 'target_claude_composer_occupied',
      label
    )
    assert.deepEqual(pane.writes, [], `${label} must never write, clear or submit`)
  }
})
