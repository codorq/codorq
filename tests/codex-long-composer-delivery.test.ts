import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { AUTOMATED_WAKE_PROMPT, VERBOSE_AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import { formatClearDirective } from '../src/core/context-policy.js'
import {
  classifyPaneForRedrive, hasStrandedRuntimeDirectiveInPane, inspectPaneInput,
  sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

// Historical long directive remains a supported classifier fixture; new nudges are bounded.
const prompt = readFileSync(new URL('./fixtures/codex-delivery-0.160.0/lifecycle-prompt.txt', import.meta.url), 'utf8')
// Codex 0.160.0: an unbordered shaded composer followed by a blank row,
// model/context status and shortcuts. Unlike Claude it has no closing rules.
function pane(text: string, above = 'Worked for 1m 3s', width = 28) {
  const rows: string[] = []
  let row = ''
  for (const word of text.split(' ')) {
    if (row && row.length + word.length + 1 > width) {
      rows.push(row)
      row = word
    } else row = row ? `${row} ${word}` : word
  }
  rows.push(row)
  return [above, '', ...rows.map((r, i) => `${i ? '  ' : '› '}${r}`), '',
    '  GPT-6.1-Sol medium · Context 78% used · weekly 76% left',
    '  ? for shortcuts                     ⚠ 2 warnings · f2 to view', ''].join('\n')
}
const submitted = pane('Ask Codex to do anything', '• Working (1s • esc to interrupt)')
function runnerFor(captures: string[]) {
  const calls: string[][] = []
  let n = 0
  const runner: TmuxRunner = args => {
    calls.push([...args])
    return { status: 0, stderr: '', stdout: args[0] === 'capture-pane'
      ? captures[Math.min(n++, captures.length - 1)] : '' }
  }
  return { runner, calls }
}
const enter = (args: string[]) => args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))

test('Codex long composer is protected and recognised as exactly our stranded directive', () => {
  const screen = pane(prompt)
  assert.ok(screen.split('\n').length > 20, 'fixture must exceed the 12-row scan')
  const { runner } = runnerFor([screen])
  assert.equal(inspectPaneInput('%3', runner, { tuiOnly: true }).status, 'user_input')
  assert.equal(hasStrandedRuntimeDirectiveInPane('%3', runner), true)
  const facts = classifyPaneForRedrive({ lines: screen.split('\n'), styledLines: null }, prompt)
  assert.equal(facts.readable && facts.composer, 'exact_prompt')
})

test('Codex long paste receives Enter and a positive turn acknowledgement', () => {
  const { runner, calls } = runnerFor([pane(prompt), submitted])
  const result = sendTextToTargetWithEnterVerification('%3', prompt, runner, { family: 'codex', settleMs: 0 })
  assert.equal(result.status, 'delivered')
  assert.equal(calls.filter(enter).length, 1)
})

test('Codex long operator input remains protected, including a suffix on a runtime directive', () => {
  for (const text of [Array(40).fill('please wait for my decision').join(' '), `${prompt} please do not submit yet`]) {
    const screen = pane(text)
    assert.equal(inspectPaneInput('%3', runnerFor([screen]).runner, { tuiOnly: true }).status, 'user_input')
    const facts = classifyPaneForRedrive({ lines: screen.split('\n'), styledLines: null }, prompt)
    assert.equal(facts.readable && facts.composer, 'other_content')
  }
})

test('Codex repeated directives are not mistaken for exactly one prompt', () => {
  const screen = pane(prompt + prompt)
  const facts = classifyPaneForRedrive({ lines: screen.split('\n'), styledLines: null }, prompt)
  assert.equal(facts.readable && facts.composer, 'other_content')
  assert.equal(inspectPaneInput('%3', runnerFor([screen]).runner, { tuiOnly: true }).status, 'user_input')
})

test('Codex answered directive above the empty composer is history, not stranded input', () => {
  const screen = pane('Ask Codex to do anything', `${pane(prompt)}\n• Checkpoint is written.\nWorked for 1m`)
  const { runner } = runnerFor([screen])
  assert.equal(hasStrandedRuntimeDirectiveInPane('%3', runner), false)
  assert.equal(inspectPaneInput('%3', runner).status, 'placeholder')
})

test('Codex lost/blank paste still refuses Enter', () => {
  const { runner, calls } = runnerFor(['', '\n'])
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, runner, { family: 'codex', settleMs: 0 }),
    e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'prompt_insertion_unverified')
  assert.equal(calls.filter(enter).length, 0)
})

test('Codex Enter-only recovery never pastes twice and retries a swallowed submit', () => {
  const calls: string[][] = []
  let submits = 0
  const runner: TmuxRunner = args => {
    calls.push([...args])
    if (enter([...args])) submits++
    return { status: 0, stderr: '', stdout: args[0] === 'capture-pane'
      ? submits >= 2 ? submitted : pane(prompt)
      : args.includes('#{pane_id}|#{pane_pid}') ? '%3|300' : '' }
  }
  assert.equal(sendTextToTargetWithEnterVerification('%3', prompt, runner, {
    family: 'codex', settleMs: 0, delayedRetryMs: 1, sleeper: () => {}, submitOnly: true,
    processLister: () => [{ pid: 300, ppid: 1, command: 'codex --no-daemon' }]
  }).status, 'delivered')
  assert.equal(calls.some(c => c[0] === 'paste-buffer' || c[0] === 'set-buffer'), false)
  assert.equal(calls.filter(enter).length, 2)
})

test('Codex Enter-only recovery rechecks operator edits before retries', () => {
  const { runner, calls } = runnerFor([pane(prompt), pane(`${prompt} wait, not yet`)])
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, runner, {
    family: 'codex', settleMs: 0, submitOnly: true
  }), TmuxDeliveryFailed)
  assert.equal(calls.filter(enter).length, 1, 'no second Enter on changed input')
  assert.equal(calls.some(c => c[0] === 'paste-buffer'), false)
})

test('Codex paragraph below a blank row and clipped composer text fail closed', () => {
  const screens = [28, 80, 120, 200].map(width =>
    pane(prompt, 'Worked for 1m 3s', width).replace('\n\n  GPT-', '\n\n  wait, do not submit yet\n\n  GPT-'))
  for (const capture of [...screens, screens[0].split('\n').slice(5).join('\n')]) {
    assert.equal(inspectPaneInput('%3', runnerFor([capture]).runner, { tuiOnly: true }).status, 'user_input')
    const facts = classifyPaneForRedrive({ lines: capture.split('\n'), styledLines: null }, prompt)
    assert.equal(facts.readable, true)
    if (!facts.readable) throw new Error('fixture is unreadable')
    assert.notEqual(facts.composer, 'exact_prompt')
    assert.equal(facts.userInput, true)
    const { runner, calls } = runnerFor([capture])
    assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, runner, {
      family: 'codex', settleMs: 0, submitOnly: true
    }), TmuxDeliveryFailed)
    assert.equal(calls.filter(enter).length, 0)
    assert.equal(calls.some(c => c[0] === 'paste-buffer'), false)
  }
})

test('Codex visible empty composer does not prove a paste arrived', () => {
  const { runner, calls } = runnerFor([pane('Ask Codex to do anything')])
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', prompt, runner, {
    family: 'codex', settleMs: 0
  }), e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'prompt_insertion_unverified')
  assert.equal(calls.filter(enter).length, 0)
})

test('Codex normal paste stops Enter retries when the operator edits the composer', () => {
  for (const text of [prompt, 'codorq-wake: automated runtime check-in']) {
    const { runner, calls } = runnerFor([pane(text), pane(`${text} wait, not yet`)])
    assert.throws(() => sendTextToTargetWithEnterVerification('%3', text, runner, {
      family: 'codex', settleMs: 0
    }), e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'prompt_ownership_changed')
    assert.equal(calls.filter(enter).length, 1, 'changed input must not receive another Enter')
    assert.equal(calls.some(c => c[0] === 'send-keys' && c.includes('C-u')), false)
    assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 1)
  }
})

test('Codex duplicated clear plus appended wake is never submitted as one intact directive', () => {
  const newest = formatClearDirective(57, 'codex', {
    id: '90f0d433-d0c9-42c2-99f7-20ef34fe1c81', driver: 'operator'
  })
  // Reconstruct the operator-reported content; no pre-Enter terminal capture was saved.
  const screen = pane(newest + newest + 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work')
  for (const submitOnly of [false, true]) {
    const { runner, calls } = runnerFor([screen])
    assert.throws(() => sendTextToTargetWithEnterVerification('%3', newest, runner, {
      family: 'codex', settleMs: 0, submitOnly
    }), TmuxDeliveryFailed)
    assert.equal(calls.filter(enter).length, 0)
  }
})

// A transcript row can be contiguous with the current composer: the prompt
// marker, not the start of that nonblank block, is the input boundary.
test('Codex transcript adjacent to placeholder or empty prompt is not operator input', () => {
  for (const text of ['Implement {feature}', '']) {
    const capture = `agent ready\n› ${text}\n  gpt-5.5 high · ~/code/codorq\n`
    assert.equal(inspectPaneInput('%3', runnerFor([capture]).runner, { tuiOnly: true }).status,
      text ? 'placeholder' : 'empty')
  }
})

test('Codex transcript adjacent to custom or long owned prompt preserves input safety', () => {
  const custom = 'agent ready\n› half typed operator note\n  gpt-5.5 high · ~/code/codorq\n'
  assert.equal(inspectPaneInput('%3', runnerFor([custom]).runner, { tuiOnly: true }).status, 'user_input')
  const capture = pane(prompt).replace('Worked for 1m 3s\n\n›', 'agent ready\n›')
  assert.equal(inspectPaneInput('%3', runnerFor([capture]).runner, { tuiOnly: true }).status, 'user_input')
  const facts = classifyPaneForRedrive({ lines: capture.split('\n'), styledLines: null }, prompt)
  assert.equal(facts.readable && facts.composer, 'exact_prompt')
})

const longWake = 'codorq-wake: directed runtime prompt (not operator-typed) — ' + prompt

test('Codex short viewport refuses an oversized paste before stranding clipped input', () => {
  const clipped = pane(longWake).split('\n').slice(-8).join('\n')
  const facts = classifyPaneForRedrive({ lines: clipped.split('\n'), styledLines: null }, longWake)
  assert.notEqual(facts.readable && facts.composer, 'exact_prompt')
  const calls: string[][] = []
  const runner: TmuxRunner = args => {
    calls.push([...args])
    return { status: 0, stderr: '', stdout: args.includes('#{pane_width}:#{pane_height}')
      ? '32:10' : args[0] === 'capture-pane' ? clipped : '' }
  }
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', longWake, runner, {
    family: 'codex', settleMs: 0
  }), e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'prompt_exceeds_composer_budget')
  assert.equal(calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
})

test('budget refusal ignores history lookalikes, operator edits and queued/busy content', () => {
  for (const screen of [pane('Ask Codex to do anything', pane(longWake)), pane(`${longWake} operator edit`),
    pane(prompt, '• Working (1s • esc to interrupt)\nQueued messages')]) {
    const calls: string[][] = []
    const runner: TmuxRunner = args => {
      calls.push([...args])
      return { status: 0, stderr: '', stdout: args.includes('#{pane_width}:#{pane_height}')
        ? '32:10' : args[0] === 'capture-pane' ? screen : '' }
    }
    assert.throws(() => sendTextToTargetWithEnterVerification('%3', longWake, runner, { family: 'codex', settleMs: 0 }),
      e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'prompt_exceeds_composer_budget')
    assert.equal(calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
  }
})

test('short Codex prompt still requires exact ownership and positive acknowledgement with geometry', () => {
  const text = 'codorq-wake: c — read direct channel'
  for (const edited of [false, true]) {
    const base = runnerFor([pane(edited ? text + ' wait' : text), submitted])
    const runner: TmuxRunner = args => args.includes('#{pane_width}:#{pane_height}')
      ? { status: 0, stdout: '80:24', stderr: '' } : base.runner(args)
    if (edited) {
      assert.throws(() => sendTextToTargetWithEnterVerification('%3', text, runner, { family: 'codex', settleMs: 0 }), TmuxDeliveryFailed)
      assert.equal(base.calls.filter(enter).length, 0)
    } else {
      assert.equal(sendTextToTargetWithEnterVerification('%3', text, runner, { family: 'codex', settleMs: 0 }).status, 'delivered')
      assert.equal(base.calls.filter(enter).length, 1)
    }
    assert.equal(base.calls.filter(c => c[0] === 'paste-buffer').length, 1)
  }
})

test('preflight counts explicit newlines and UTF-8 without changing submit-only recovery', () => {
  for (const text of ['codorq-wake: ' + 'c\n'.repeat(8), 'codorq-wake: ' + '界'.repeat(100)]) {
    const calls: string[][] = []
    const runner: TmuxRunner = args => {
      calls.push([...args])
      return { status: 0, stderr: '', stdout: '80:24' }
    }
    assert.throws(() => sendTextToTargetWithEnterVerification('%3', text, runner, { family: 'codex', settleMs: 0 }),
      e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'prompt_exceeds_composer_budget')
    assert.equal(calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
  }
  const base = runnerFor([pane(longWake), submitted])
  const runner: TmuxRunner = args => args.includes('#{pane_width}:#{pane_height}')
    ? { status: 0, stdout: '32:10', stderr: '' } : base.runner(args)
  assert.equal(sendTextToTargetWithEnterVerification('%3', longWake, runner, { family: 'codex', settleMs: 0, submitOnly: true }).status, 'delivered')
  assert.equal(base.calls.some(c => c[0] === 'paste-buffer'), false)
})


test('routine check-in wake fits the observed 62 by 9 pane without relaxing the paste budget', () => {
  const oldCalls: string[][] = []
  const refused: TmuxRunner = args => {
    oldCalls.push([...args])
    return { status: 0, stderr: '', stdout: args.includes('#{pane_width}:#{pane_height}') ? '62:9' : '' }
  }
  assert.throws(() => sendTextToTargetWithEnterVerification('%3', VERBOSE_AUTOMATED_WAKE_PROMPT, refused, {
    family: 'codex', settleMs: 0
  }), e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'prompt_exceeds_composer_budget')
  assert.equal(oldCalls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)

  const { runner, calls } = runnerFor([pane(AUTOMATED_WAKE_PROMPT), submitted])
  const small: TmuxRunner = args => args.includes('#{pane_width}:#{pane_height}')
    ? { status: 0, stderr: '', stdout: '62:9' } : runner(args)
  assert.equal(sendTextToTargetWithEnterVerification('%3', AUTOMATED_WAKE_PROMPT, small, {
    family: 'codex', settleMs: 0
  }).status, 'delivered')
  assert.equal(calls.filter(enter).length, 1)
  assert.ok(calls.some(c => c[0] === 'set-buffer' && c.includes(AUTOMATED_WAKE_PROMPT)))
})
