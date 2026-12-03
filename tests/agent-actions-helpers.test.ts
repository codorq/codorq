import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decoratePaneTitleForPause, buildAgentChannelTopic } from '../src/web/routes/agent-actions.js'
import {
  buildDeleteBufferArgs,
  buildEnterKeyArgs,
  buildEnterRetryKeyArgs,
  buildPasteBufferArgs,
  buildSendKeysArgs,
  buildSetBufferArgs,
  sendKeysToTarget,
  sendTextToTargetWithEnterVerification,
  TmuxDeliveryFailed,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

test('decoratePaneTitleForPause appends [paused] when paused', () => {
  assert.equal(decoratePaneTitleForPause('claude-1 [dev]', true), 'claude-1 [dev] [paused]')
})

test('decoratePaneTitleForPause strips [paused] when resuming', () => {
  assert.equal(decoratePaneTitleForPause('claude-1 [dev] [paused]', false), 'claude-1 [dev]')
})

test('decoratePaneTitleForPause is idempotent when re-pausing', () => {
  assert.equal(decoratePaneTitleForPause('claude-1 [dev] [paused]', true), 'claude-1 [dev] [paused]')
})

test('decoratePaneTitleForPause is idempotent when re-resuming a clean title', () => {
  assert.equal(decoratePaneTitleForPause('claude-1 [dev]', false), 'claude-1 [dev]')
})

test('buildAgentChannelTopic uses workspace/<ws>/agent/<agentId>', () => {
  assert.equal(buildAgentChannelTopic('codorq-runtime', 'claude-codorq-runtime-231'),
    'workspace/codorq-runtime/agent/claude-codorq-runtime-231')
})

test('buildSendKeysArgs builds correct target and single key without Enter', () => {
  assert.deepEqual(
    buildSendKeysArgs('%2', 'c', false),
    ['send-keys', '-t', '%2', '-l', 'c']
  )
})

test('buildSendKeysArgs sends literal text even when enter=true', () => {
  assert.deepEqual(
    buildSendKeysArgs('%2', 'c', true),
    ['send-keys', '-t', '%2', '-l', 'c']
  )
})

test('buildSendKeysArgs handles multi-char input', () => {
  const args = buildSendKeysArgs('%0', 'hello world', false)
  assert.equal(args[4], 'hello world')
  assert.equal(args.length, 5)
})

test('buildSendKeysArgs with enter=true still keeps input literal', () => {
  const args = buildSendKeysArgs('%1', 'npm test', true)
  assert.deepEqual(args, ['send-keys', '-t', '%1', '-l', 'npm test'])
})

test('buildEnterKeyArgs builds a separate C-m submit keypress', () => {
  assert.deepEqual(buildEnterKeyArgs('%1'), ['send-keys', '-t', '%1', 'C-m'])
})

test('buildEnterRetryKeyArgs builds a named Enter retry keypress', () => {
  assert.deepEqual(buildEnterRetryKeyArgs('%1'), ['send-keys', '-t', '%1', 'Enter'])
})

test('buildSetBufferArgs writes literal text to a named tmux buffer', () => {
  assert.deepEqual(
    buildSetBufferArgs('codorq-input-test', 'c'),
    ['set-buffer', '-b', 'codorq-input-test', '--', 'c']
  )
})

test('buildPasteBufferArgs uses bracketed paste for TUI prompt input', () => {
  assert.deepEqual(
    buildPasteBufferArgs('%4', 'codorq-input-test'),
    ['paste-buffer', '-p', '-b', 'codorq-input-test', '-t', '%4']
  )
})

test('buildDeleteBufferArgs removes the transient tmux buffer', () => {
  assert.deepEqual(buildDeleteBufferArgs('codorq-input-test'), ['delete-buffer', '-b', 'codorq-input-test'])
})

test('sendKeysToTarget pastes text before submitting Enter', () => {
  const calls: string[][] = []
  let captureCount = 0
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'capture-pane') {
      captureCount++
      return {
        status: 0,
        stdout: captureCount === 1 ? '› my-command-text\n  gpt-5.5 medium · ~/code/codorq\n' : '• Working (1s · esc to interrupt)\n',
        stderr: ''
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  sendKeysToTarget('%4', 'c', { enter: true }, runner)

  assert.equal(calls.length, 7)
  assert.deepEqual(calls[0], ['display-message', '-p', '-t', '%4', '#{pane_in_mode}'])
  assert.equal(calls[1][0], 'set-buffer')
  assert.equal(calls[1][1], '-b')
  const bufferName = calls[1][2]
  assert.equal(calls[1][3], '--')
  assert.equal(calls[1][4], 'c')
  assert.deepEqual(calls[2], ['paste-buffer', '-p', '-b', bufferName, '-t', '%4'])
  assert.deepEqual(calls[3], ['delete-buffer', '-b', bufferName])
  assert.deepEqual(calls[4], ['capture-pane', '-t', '%4', '-p', '-J', '-e'])
  assert.deepEqual(calls[5], ['send-keys', '-t', '%4', 'C-m'])
  assert.deepEqual(calls[6], ['capture-pane', '-t', '%4', '-p', '-J', '-e'])
})

test('verified tmux delivery retries Enter when prompt remains pending', () => {
  const calls: string[][] = []
  let captureCount = 0
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'capture-pane') {
      captureCount += 1
      return {
        status: 0,
        stdout: captureCount <= 2 ? '$ codorq-wake: auto\n' : '$ \n',
        stderr: ''
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  sendTextToTargetWithEnterVerification('%4', 'codorq-wake: auto', runner)

  assert.equal(calls.filter((call) => call[0] === 'send-keys' && call.includes('C-m')).length, 1)
  assert.equal(calls.filter((call) => call[0] === 'send-keys' && call.includes('Enter')).length, 1)
  assert.equal(calls.filter((call) => call[0] === 'capture-pane').length, 3)
})

test('verified tmux delivery reports structured delivery_failed diagnostics', () => {
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: '$ codorq-wake: auto\n', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  assert.throws(
    () => sendTextToTargetWithEnterVerification('%4', 'codorq-wake: auto', runner, { delayedRetryMs: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof TmuxDeliveryFailed)
      assert.equal(error.diagnostic.status, 'delivery_failed')
      assert.equal(error.diagnostic.target, '%4')
      assert.equal(error.diagnostic.inputPreview, 'codorq-wake: auto')
      assert.match(error.diagnostic.captureAfterRetry, /codorq-wake: auto/)
      return true
    }
  )
  assert.equal(calls.filter((call) => call[0] === 'send-keys' && call.includes('C-m')).length, 2)
  assert.equal(calls.filter((call) => call[0] === 'send-keys' && call.includes('Enter')).length, 3)
})
