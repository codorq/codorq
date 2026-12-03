import test from 'node:test'
import assert from 'node:assert/strict'
import { codexPromptFitsComposer } from '../src/terminal/composer-budget.js'
import { isRoutineCheckInPrompt, selectBoundedRoutineCheckIn, SHORT_ROUTINE_CHECK_IN, type RoutineWakeHandoff } from '../src/core/routine-wake-prompt.js'
import { sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

const directed = 'codorq-wake: directed runtime prompt (not operator-typed) — c'
const current: RoutineWakeHandoff = { workspaceId: 'ws', agentId: 'agent', bindingId: 'binding', sessionId: 'session', target: '%29', prompt: directed }
const choose = (geometry = '59:9', durable: RoutineWakeHandoff | undefined = current) => selectBoundedRoutineCheckIn({ current, durable, geometry })

test('observed59x9 verbose single-c fails, exact durable routine trigger fits without relaxing budget', () => {
  assert.equal(codexPromptFitsComposer(directed, '59:9'), false)
  assert.equal(codexPromptFitsComposer(SHORT_ROUTINE_CHECK_IN, '59:9'), true)
  assert.equal(choose(), SHORT_ROUTINE_CHECK_IN)
  const calls: string[][] = []
  const runner: TmuxRunner = args => { calls.push([...args]); return { status: 0, stderr: '', stdout: args.includes('#{pane_width}:#{pane_height}') ? '59:9' : '' } }
  assert.throws(() => sendTextToTargetWithEnterVerification('%29', directed, runner, { family: 'codex', settleMs: 0 }), e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'prompt_exceeds_composer_budget')
  assert.equal(calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
})

test('absent durable instruction, wrong current recipient or smaller/unknown budget never substitutes copy', () => {
  assert.equal(selectBoundedRoutineCheckIn({ current, geometry: '59:9' }), directed)
  for (const key of Object.keys(current) as Array<keyof RoutineWakeHandoff>) {
    assert.equal(choose('59:9', { ...current, [key]: 'different' }), directed, key)
  }
  for (const geometry of ['28:9', 'unknown', '', '0:0']) assert.equal(choose(geometry), directed)
  assert.equal(choose('212:50'), directed, 'fitting original remains unchanged')
})

test('canonical routine attention is already bounded; arbitrary custom, roles and lifecycle authority stay explicit', () => {
  assert.ok(isRoutineCheckInPrompt(SHORT_ROUTINE_CHECK_IN))
  for (const prompt of [SHORT_ROUTINE_CHECK_IN, 'codorq-wake: lead', 'c qa', 'codorq-wake: attention — approve release', 'codorq-clear: cycle123', 'codorq-compact: checkpoint', directed + ' — read channel', directed + '\nrestart server']) {
    const scope = { ...current, prompt }
    assert.equal(selectBoundedRoutineCheckIn({ current: scope, durable: scope, geometry: '59:9' }), prompt)
  }
})

test('budget preserves UTF8/newline/tab accounting and unknown geometry policy', () => {
  assert.equal(codexPromptFitsComposer('界'.repeat(10), '59:9'), false)
  assert.equal(codexPromptFitsComposer('c\nc', '59:9'), false)
  assert.equal(codexPromptFitsComposer('\t'.repeat(4), '59:9'), false)
  assert.equal(codexPromptFitsComposer('c', 'unreadable'), null)
})


test('chosen59x9 routine prompt still needs exact insertion ownership and positive submitted turn', () => {
  const text = choose()
  for (const edited of [false, true]) {
    let captures = 0
    const calls: string[][] = []
    const pane = (value: string, above = 'Worked for 1m') => `${above}\n\n› ${value}\n\n  GPT-6.1-Sol high · Context 78% used\n  ? for shortcuts\n`
    const runner: TmuxRunner = args => {
      calls.push([...args])
      const stdout = args.includes('#{pane_width}:#{pane_height}') ? '59:9'
        : args[0] === 'capture-pane' ? (++captures === 1 ? pane(edited ? text + ' wait' : text) : pane('Ask Codex to do anything', '• Working (1s • esc to interrupt)')) : ''
      return { status: 0, stdout, stderr: '' }
    }
    if (edited) assert.throws(() => sendTextToTargetWithEnterVerification('%29', text, runner, { family: 'codex', settleMs: 0 }), TmuxDeliveryFailed)
    else assert.equal(sendTextToTargetWithEnterVerification('%29', text, runner, { family: 'codex', settleMs: 0 }).status, 'delivered')
    assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(calls.filter(c => c[0] === 'send-keys').length, edited ? 0 : 1)
  }
})
