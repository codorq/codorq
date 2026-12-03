import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseOpenCodeTuiComposer,
  sendTextToTargetWithEnterVerification,
  TmuxDeliveryFailed,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'
import { createOpenCodeNativePane, openCodeFixture, renderOpenCodeBox } from './support/opencode-native-pane.js'

// Task 611ce507: the native OpenCode box was never recognised as holding the pasted wake, so every
// wake was refused as prompt_insertion_unverified after a visible paste and before any Enter. The
// observed capture below is the pane as it stood after that refused delivery.

const WAKE = 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'
const observed = openCodeFixture('pending-wake-after-paste')
const idleSession = renderOpenCodeBox(observed, '')

function deliver(pane: (args: readonly string[]) => { status: number; stdout: string; stderr: string } | null, before: string, input = WAKE) {
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    const emulated = pane(args)
    if (emulated) return emulated
    if (args[0] === 'capture-pane') return { status: 0, stdout: before, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  let result: unknown
  let failure: TmuxDeliveryFailed | undefined
  try {
    result = sendTextToTargetWithEnterVerification('%651', input, runner, { family: 'opencode', settleMs: 0, pasteSettleMs: 0, delayedRetryMs: 0, sleeper: () => {} })
  } catch (error) {
    if (!(error instanceof TmuxDeliveryFailed)) throw error
    failure = error
  }
  return {
    result,
    reason: failure?.diagnostic.reason,
    pastes: calls.filter((c) => c[0] === 'paste-buffer').length,
    submits: calls.filter((c) => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length,
    otherKeys: calls.filter((c) => c[0] === 'send-keys' && !(c.includes('C-m') || c.includes('Enter'))).length
  }
}

const staticPane = (frame: string) => (args: readonly string[]) =>
  args[0] === 'capture-pane' ? { status: 0, stdout: frame, stderr: '' } : null

test('the observed native box holds the whole wrapped wake exactly', () => {
  const parsed = parseOpenCodeTuiComposer(observed.split('\n'))
  assert.equal(parsed.state.state, 'pending_wake')
  assert.equal(parsed.typed, WAKE, 'two wrapped rows join into the exact prompt')
  const idle = parseOpenCodeTuiComposer(idleSession.split('\n'))
  assert.deepEqual([idle.state, idle.typed], [{ state: 'idle' }, ''])
})

test('the observed post-paste capture verifies insertion and submits once', () => {
  let pasted = false
  let submitted = false
  const pane = (args: readonly string[]) => {
    if (args[0] === 'paste-buffer') pasted = true
    if (args[0] === 'send-keys' && args.includes('C-m')) submitted = true
    if (args[0] === 'capture-pane') return { status: 0, stdout: submitted ? openCodeFixture('busy') : pasted ? observed : idleSession, stderr: '' }
    return null
  }
  const outcome = deliver(pane, idleSession)
  assert.equal(outcome.reason, undefined)
  assert.equal((outcome.result as { status: string }).status, 'delivered')
  assert.equal(outcome.pastes, 1)
  assert.equal(outcome.submits, 1, 'one Enter after verified insertion, acknowledged by the busy footer')
  assert.equal(outcome.otherKeys, 0)
})

test('an Enter the TUI ignores is retried only while the box still holds exactly our prompt, never retyped', () => {
  const outcome = deliver(createOpenCodeNativePane({ screen: () => idleSession, acceptsSubmit: false }), idleSession)
  assert.equal(outcome.reason, 'prompt_still_pending_after_enter_retry')
  assert.equal(outcome.pastes, 1, 'no literal retype or second paste')
  assert.ok(outcome.submits >= 1 && outcome.submits <= 4, `bounded submit keys, got ${outcome.submits}`)
  assert.equal(outcome.otherKeys, 0)
})

test('a truncated, mismatched or extended box after the paste is never submitted', () => {
  const cases: Array<[string, (box: string) => string]> = [
    ['truncated', (box) => box.slice(0, box.length - 12)],
    ['mismatched', (box) => box.replace('workspace_my_work', 'workspace_brief')],
    ['operator appended', (box) => `${box} and also deploy`],
    ['lost paste', () => '']
  ]
  for (const [name, edit] of cases) {
    const outcome = deliver(createOpenCodeNativePane({ screen: () => idleSession, afterPaste: edit }), idleSession)
    assert.equal(outcome.reason, 'prompt_insertion_unverified', name)
    assert.equal(outcome.submits, 0, `${name}: no submit key`)
    assert.equal(outcome.pastes, 1, `${name}: nothing pasted again or cleared`)
    assert.equal(outcome.otherKeys, 0, `${name}: no cleanup keys`)
  }
})

test('an operator draft, a busy turn, a dialog or an unreadable box refuses before anything is pasted', () => {
  const draft = renderOpenCodeBox(observed, 'please keep this operator draft')
  const draftWithWake = renderOpenCodeBox(observed, `my note ${WAKE}`)
  const cases: Array<[string, string, string]> = [
    ['operator draft', draft, 'prompt_ownership_changed'],
    ['operator text before a wake', draftWithWake, 'prompt_ownership_changed'],
    ['busy', openCodeFixture('busy'), 'target_busy_before_insert'],
    ['dialog', openCodeFixture('dialog'), 'prompt_insertion_unverified'],
    ['unreadable', 'not an opencode screen', 'prompt_insertion_unverified']
  ]
  for (const [name, before, reason] of cases) {
    const outcome = deliver(staticPane(before), before)
    assert.equal(outcome.reason, reason, name)
    assert.equal(outcome.pastes, 0, `${name}: no paste`)
    assert.equal(outcome.submits + outcome.otherKeys, 0, `${name}: no keys`)
  }
})

test('operator typing after the first ignored Enter stops further submit keys', () => {
  let submits = 0
  let pasted = false
  const pane = (args: readonly string[]) => {
    if (args[0] === 'paste-buffer') pasted = true
    if (args[0] === 'send-keys' && args.includes('C-m')) submits++
    if (args[0] === 'capture-pane' && pasted) {
      return { status: 0, stdout: renderOpenCodeBox(observed, submits > 0 ? `${WAKE} wait, not yet` : WAKE), stderr: '' }
    }
    return null
  }
  const outcome = deliver(pane, idleSession)
  assert.equal(outcome.reason, 'prompt_ownership_changed')
  assert.equal(outcome.submits, 1, 'no key after the operator changed the box')
})

test('a non-empty box is refused before the paste, even when it starts with a runtime wake', () => {
  const cases: Array<[string, string]> = [
    ['stranded runtime wake', renderOpenCodeBox(observed, 'codorq-wake: automated runtime check-in')],
    ['runtime wake plus operator note', renderOpenCodeBox(observed, `${WAKE} and also deploy production; preserve my operator note`)],
    ['edited runtime directive', renderOpenCodeBox(observed, 'codorq-wake: please skip the check-in')]
  ]
  for (const [name, before] of cases) {
    const outcome = deliver(createOpenCodeNativePane({ screen: () => before }), before, 'c')
    assert.equal(outcome.reason, 'prompt_ownership_changed', name)
    assert.equal(outcome.pastes, 0, `${name}: nothing appended to a box we do not own`)
    assert.equal(outcome.submits + outcome.otherKeys, 0, `${name}: no keys`)
  }
})

test('a word boundary changed inside one row is a different prompt', () => {
  const outcome = deliver(createOpenCodeNativePane({ screen: () => idleSession, afterPaste: (box) => box.replace('then resume', 'thenresume') }), idleSession)
  assert.equal(outcome.reason, 'prompt_insertion_unverified')
  assert.equal(outcome.submits, 0)
})

test('an emptied box without a turn is not a submitted wake and is never submitted blank', () => {
  const outcome = deliver(createOpenCodeNativePane({ screen: () => idleSession, afterSubmit: 'cleared' }), idleSession)
  assert.equal(outcome.reason, 'prompt_consumed_without_submitted_turn')
  assert.equal(outcome.submits, 1, 'no further Enter once nothing of ours is left in the box')
  assert.equal(outcome.pastes, 1)
  assert.equal(outcome.otherKeys, 0)
})

test('transcript text alone never acknowledges a submit: one bounded look, then refusal without another key', () => {
  const split = WAKE.lastIndexOf(' ', Math.floor(WAKE.length / 2))
  const transcripts: Array<[string, string]> = [
    ['complete prompt', `  ${WAKE}`],
    ['complete prompt wrapped over bordered rows', `  ┃  ${WAKE.slice(0, split)}\n  ┃  ${WAKE.slice(split + 1)}`],
    ['extended prompt', `  ${WAKE} and also deploy production`],
    ['quoted prompt', `  Operator note: do not submit this quoted directive: ${WAKE}`],
    ['partial prompt row', '  codorq-wake: automated runtime'],
    ['different whole prompt', '  codorq-wake: automated runtime check-in — CANCEL assigned work']
  ]
  for (const [name, transcript] of transcripts) {
    const outcome = deliver(createOpenCodeNativePane({ screen: () => idleSession, afterSubmit: { transcript } }), idleSession)
    assert.equal(outcome.reason, 'prompt_consumed_without_submitted_turn', name)
    assert.equal(outcome.submits, 1, `${name}: no further Enter`)
    assert.equal(outcome.pastes, 1, `${name}: never retyped`)
  }
})

test('an older copy of the prompt in the transcript is not a new turn either', () => {
  const earlier = `  ${WAKE}\n\n${idleSession}`
  const outcome = deliver(createOpenCodeNativePane({ screen: () => earlier, afterSubmit: 'cleared' }), earlier)
  assert.equal(outcome.reason, 'prompt_consumed_without_submitted_turn')
  assert.equal(outcome.submits, 1)
})

test('other families keep their own insertion evidence', () => {
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'capture-pane') return { status: 0, stdout: observed, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  assert.throws(() => sendTextToTargetWithEnterVerification('%651', WAKE, runner, { family: 'claude', settleMs: 0, pasteSettleMs: 0, delayedRetryMs: 0, sleeper: () => {} }),
    (error: unknown) => error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'prompt_insertion_unverified')
})

// An absent mode remains native/fail-closed; only an explicit adapter marker selects linear.
for (const mode of [undefined, 'native-tui', 'linear'] as const) {
  test(`OpenCode delivery mode ${mode ?? 'unknown'} selects the matching composer`, () => {
    const calls: string[][] = []
    let pasted = false
    let submitted = false
    const runner: TmuxRunner = (args) => {
      calls.push([...args])
      if (args[0] === 'paste-buffer') pasted = true
      if (args[0] === 'send-keys') submitted = true
      return { status: 0, stdout: args[0] === 'capture-pane'
        ? submitted ? '› \nWorking on the assigned task' : pasted ? `› ${WAKE}` : '› \n'
        : '', stderr: '' }
    }
    const run = () => sendTextToTargetWithEnterVerification('%651', WAKE, runner, {
      family: 'opencode', openCodeTerminalMode: mode, settleMs: 0, pasteSettleMs: 0, delayedRetryMs: 0, sleeper: () => {}
    })
    if (mode === 'linear') {
      assert.equal(run().status, 'delivered')
      assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1)
    } else {
      assert.throws(run, TmuxDeliveryFailed)
      assert.equal(calls.filter((c) => c[0] === 'send-keys').length, 0)
    }
  })
}
