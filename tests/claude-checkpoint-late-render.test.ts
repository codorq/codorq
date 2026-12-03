import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CLAUDE_CHECKPOINT_LATE_RENDER_READS, sendTextToTargetWithEnterVerification, TmuxDeliveryFailed,
  type TmuxDeliveryAttempt, type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

// Task 870c85b3, after diagnostic 67b83e65. At 19:17:56Z the compact checkpoint for pane %12 was
// pasted into an 81-column Claude composer, both fixed reads (200 ms after the paste, then 400 ms
// later) failed to see the whole directive, and the runtime left it unsubmitted until the operator
// pressed Enter. A later frame held the exact three-row directive. Frames reconstructed from that
// transcript and geometry, as in the diagnostic's replay; no dispatch-time capture was retained.
const COLUMNS = 81
const PANE = '%906783'
const PROMPT_ROWS = [
  'codorq-compact: 41% — capture_checkpoint per Codorq skill;',
  'contextLifecycleCycleId 41b81c08-5283-41c1-96aa-f5d853eb5d20,',
  'contextLifecycleAction compact. Await runtime reset.'
]
const PROMPT = PROMPT_ROWS.join(' ')
const EDITOR_ROWS = PROMPT_ROWS.map((row, i) => `${i === 0 ? '❯ ' : '  '}${row}`)
const FOOTER = ['  [Opus 4.8] codorq', '  ⏵⏵ auto mode on (shift+tab to cycle)']

function frame(rows: string[], transcript = ['✻ Prior turn ended.'], footer = FOOTER, columns = COLUMNS): string {
  const rule = '─'.repeat(columns)
  return [...transcript, rule, ...rows.map(row => row.padEnd(columns)), rule, ...footer, ''].join('\n')
}

const EMPTY = frame(['❯ '])
const EXACT = frame(EDITOR_ROWS)
const FIRST_ROW = frame(EDITOR_ROWS.slice(0, 1))
const TWO_ROWS = frame(EDITOR_ROWS.slice(0, 2))
const MID_WORD = frame([...EDITOR_ROWS.slice(0, 2), '  contextLifecycleAction comp'])
const ACKNOWLEDGED = frame(['❯ '], [`> ${PROMPT}`, '✻ Working…'])
const UNKNOWN_FOOTER = frame(EDITOR_ROWS, undefined, [...FOOTER, 'unrecognized status row'])

interface PaneScript {
  // Frames returned by successive captures after the paste; the last one repeats.
  afterPaste: string[]
  initial?: string
  width?: string | null
  // Values returned by width and pane-id probes after the paste, in order; the last one repeats.
  widthAfterPaste?: string[]
  paneIdAfterPaste?: string[]
}

function pane(script: PaneScript) {
  const writes: string[] = []
  const sleeps: number[] = []
  const captures: string[] = []
  let pasted = false
  let submitted = false
  let widthReads = 0
  let paneReads = 0
  const pick = (list: string[] | undefined, index: number, fallback: string) =>
    list && list.length > 0 ? list[Math.min(index, list.length - 1)] : fallback
  const runner: TmuxRunner = args => {
    let stdout = ''
    if (args[0] === 'capture-pane') {
      stdout = script.initial ?? EMPTY
      if (pasted) {
        stdout = submitted ? ACKNOWLEDGED : script.afterPaste[Math.min(captures.length, script.afterPaste.length - 1)]
        captures.push(stdout)
      }
    }
    if (args[0] === 'display-message') {
      if (args.includes('#{pane_in_mode}')) stdout = '0'
      if (args.includes('#{pane_current_command}')) stdout = 'claude'
      if (args.includes('#{pane_id}')) stdout = pasted ? pick(script.paneIdAfterPaste, paneReads++, PANE) : PANE
      if (args.includes('#{pane_width}')) {
        if (script.width === null) return { status: 1, stdout: '', stderr: 'simulated width probe failure' }
        stdout = pasted ? pick(script.widthAfterPaste, widthReads++, script.width ?? String(COLUMNS)) : script.width ?? String(COLUMNS)
      }
    }
    if (args[0] === 'paste-buffer') {
      writes.push('paste')
      pasted = true
    }
    if (args[0] === 'send-keys') {
      writes.push(args.at(-1) ?? '')
      submitted = true
    }
    return { status: 0, stdout, stderr: '' }
  }
  const deliver = (submitOnly = false) => sendTextToTargetWithEnterVerification(PANE, PROMPT, runner, {
    family: 'claude', model: 'opus', claudeCheckpointInstruction: true, expectedCheckpointPaneId: PANE,
    refuseSubmitWhileBusy: true, submitOnly, sleeper: ms => sleeps.push(ms)
  })
  return { deliver, writes, sleeps, captures }
}

const actions = (attempts: TmuxDeliveryAttempt[]) => attempts.map(({ action, observation }) =>
  observation ? `${action}:${observation}` : action)

function refusal(p: ReturnType<typeof pane>): TmuxDeliveryFailed {
  try {
    p.deliver()
  } catch (error) {
    assert.ok(error instanceof TmuxDeliveryFailed)
    return error
  }
  assert.fail('delivery was expected to refuse')
}

test('the %12 late render: both fixed reads incomplete, a later exact frame submits once', () => {
  const p = pane({ afterPaste: [TWO_ROWS, TWO_ROWS, EXACT] })
  const receipt = p.deliver()
  assert.equal(receipt.status, 'delivered')
  assert.deepEqual(actions(receipt.attempts), ['paste', 'paste_verify', 'paste_reobserve:exact', 'initial_enter'])
  assert.deepEqual(p.writes, ['paste', 'C-m'], 'one paste, one Enter, no re-paste')
  assert.deepEqual(p.sleeps.slice(0, 3), [200, 400, 400])
})

test('a directive painting row by row, mid-word included, is followed until it is exact', () => {
  const p = pane({ afterPaste: [FIRST_ROW, FIRST_ROW, TWO_ROWS, MID_WORD, EXACT] })
  const receipt = p.deliver()
  assert.deepEqual(actions(receipt.attempts), [
    'paste', 'paste_verify', 'paste_reobserve:rendering', 'paste_reobserve:rendering', 'paste_reobserve:exact', 'initial_enter'
  ])
  assert.deepEqual(p.writes, ['paste', 'C-m'])
})

test('the late frame may carry a different recognized footer', () => {
  const cosmetic = frame(EDITOR_ROWS, undefined, ['  [Opus 4.8] codorq | 41%', '  ⏸ plan mode on (shift+tab to cycle)'])
  const p = pane({ afterPaste: [TWO_ROWS, TWO_ROWS, cosmetic] })
  assert.equal(p.deliver().status, 'delivered')
  assert.deepEqual(p.writes, ['paste', 'C-m'])
})

test('an unrecognized row keeps the frame unproven; a later recognized frame can still submit', () => {
  const p = pane({ afterPaste: [UNKNOWN_FOOTER, UNKNOWN_FOOTER, UNKNOWN_FOOTER, EXACT] })
  const receipt = p.deliver()
  assert.deepEqual(actions(receipt.attempts), [
    'paste', 'paste_verify', 'paste_reobserve:unreadable', 'paste_reobserve:exact', 'initial_enter'
  ])
  assert.deepEqual(p.writes, ['paste', 'C-m'])
})

test('the extra reads are bounded and observable; a directive that never finishes is never submitted', () => {
  for (const stuck of [TWO_ROWS, UNKNOWN_FOOTER, EMPTY]) {
    const p = pane({ afterPaste: [stuck] })
    const error = refusal(p)
    assert.equal(error.diagnostic.reason, 'prompt_insertion_unverified')
    const reads = (error.diagnostic.attempts ?? []).filter(attempt => attempt.action === 'paste_reobserve')
    assert.equal(reads.length, CLAUDE_CHECKPOINT_LATE_RENDER_READS)
    assert.ok(reads.every(attempt => attempt.pendingAfter))
    assert.equal(p.captures.length, 2 + CLAUDE_CHECKPOINT_LATE_RENDER_READS)
    assert.deepEqual(p.sleeps, [200, 400, ...Array(CLAUDE_CHECKPOINT_LATE_RENDER_READS).fill(400)])
    assert.deepEqual(p.writes, ['paste'])
  }
})

for (const [label, late, observation] of [
  ['an operator edit while it paints', frame([...EDITOR_ROWS.slice(0, 2), '  contextLifecycleAction clear. Await runtime reset.']), 'changed'],
  ['operator text appended to the directive', frame([...EDITOR_ROWS, '  and also this']), 'changed'],
  ['a manual Enter whose turn is running', ACKNOWLEDGED, 'busy'],
  ['an emptied composer', EMPTY, 'changed'],
  ['a turn that started', frame(EDITOR_ROWS, undefined, [FOOTER[0], `${FOOTER[1]} · esc to interrupt`]), 'busy'],
  ['a permission prompt', frame(['❯ 1. Yes', '  2. No'], ['Do you want to proceed?']), 'modal']
] as const) {
  test(`${label} during the extra reads stops them with no Enter`, () => {
    const p = pane({ afterPaste: [TWO_ROWS, TWO_ROWS, late, EXACT] })
    const error = refusal(p)
    assert.equal(error.diagnostic.reason, 'prompt_insertion_unverified')
    assert.deepEqual(actions(error.diagnostic.attempts ?? []), ['paste', 'paste_verify', `paste_reobserve:${observation}`])
    assert.deepEqual(p.writes, ['paste'], 'no Enter and no re-paste')
  })
}

// Findings 61290260 and 8d5049ee: evidence already seen by a fixed read ends the recovery, even
// when the second fixed read or a later frame is exact.
const ADVERSE = [
  ['an operator edit', frame([...EDITOR_ROWS.slice(0, 2), '  contextLifecycleAction clear. Await runtime reset.'])],
  ['operator text appended', frame([...EDITOR_ROWS, '  and also this'])],
  ['a manual Enter whose turn is running', ACKNOWLEDGED],
  ['a turn that started', frame(EDITOR_ROWS.slice(0, 2), undefined, [FOOTER[0], `${FOOTER[1]} · esc to interrupt`])],
  ['a permission prompt', frame(['❯ 1. Yes', '  2. No'], ['Do you want to proceed?'])]
] as const
for (const [label, adverse] of ADVERSE) {
  for (const [read, afterPaste] of [
    ['first', [adverse, TWO_ROWS, EXACT]],
    ['second', [TWO_ROWS, adverse, EXACT]],
    ['first, with the second fixed read exact', [adverse, EXACT, EXACT]]
  ] as const) {
    test(`${label} at the ${read} fixed read ends recovery: no extra read, no Enter, even if a later frame is exact`, () => {
      const p = pane({ afterPaste: [...afterPaste] })
      const error = refusal(p)
      assert.equal(error.diagnostic.reason, 'prompt_insertion_unverified')
      assert.deepEqual(actions(error.diagnostic.attempts ?? []), ['paste', 'paste_verify'])
      assert.equal(p.captures.length, 2)
      assert.deepEqual(p.writes, ['paste'])
    })
  }
}

test('a composer emptied after part of the directive was drawn ends recovery at the fixed reads: no Enter', () => {
  const p = pane({ afterPaste: [TWO_ROWS, EMPTY, EXACT] })
  const error = refusal(p)
  assert.deepEqual(actions(error.diagnostic.attempts ?? []), ['paste', 'paste_verify'])
  assert.deepEqual(p.writes, ['paste'])
})

test('a partial frame at the first fixed read still lets an exact second read submit once', () => {
  const p = pane({ afterPaste: [TWO_ROWS, EXACT] })
  const receipt = p.deliver()
  assert.deepEqual(actions(receipt.attempts), ['paste', 'paste_verify', 'initial_enter'])
  assert.deepEqual(p.writes, ['paste', 'C-m'])
})

test('a composer that has drawn nothing of the paste yet is still painting', () => {
  const cases: Array<[string[], string[]]> = [
    [[EMPTY, EXACT], ['paste', 'paste_verify', 'initial_enter']],
    [[EMPTY, TWO_ROWS, EXACT], ['paste', 'paste_verify', 'paste_reobserve:exact', 'initial_enter']],
    [[EMPTY, EMPTY, FIRST_ROW, EXACT], ['paste', 'paste_verify', 'paste_reobserve:rendering', 'paste_reobserve:exact', 'initial_enter']]
  ]
  for (const [afterPaste, expected] of cases) {
    const p = pane({ afterPaste })
    const receipt = p.deliver()
    assert.deepEqual(actions(receipt.attempts), expected)
    assert.deepEqual(p.writes, ['paste', 'C-m'])
  }
})

test('a switched pane or changed width stops the extra reads with no Enter', () => {
  const cases: Array<[PaneScript, string]> = [
    [{ afterPaste: [TWO_ROWS, TWO_ROWS, EXACT], paneIdAfterPaste: ['%7'] }, 'pane_changed'],
    [{ afterPaste: [TWO_ROWS, TWO_ROWS, EXACT], widthAfterPaste: [String(COLUMNS - 1)] }, 'width_changed']
  ]
  for (const [script, observation] of cases) {
    const p = pane(script)
    const error = refusal(p)
    assert.deepEqual(actions(error.diagnostic.attempts ?? []), ['paste', 'paste_verify', `paste_reobserve:${observation}`])
    assert.deepEqual(p.writes, ['paste'])
  }
})

test('whole directive text that the fresh width cannot prove is not still painting: no extra read, no Enter', () => {
  const p = pane({ afterPaste: [EXACT], width: String(COLUMNS - 1) })
  const error = refusal(p)
  assert.deepEqual(actions(error.diagnostic.attempts ?? []), ['paste', 'paste_verify'])
  assert.deepEqual(p.writes, ['paste'])
})

test('without a width from the fresh paste there are no extra reads', () => {
  const p = pane({ afterPaste: [TWO_ROWS, TWO_ROWS, EXACT], width: null })
  const error = refusal(p)
  assert.deepEqual(actions(error.diagnostic.attempts ?? []), ['paste', 'paste_verify'])
  assert.deepEqual(p.writes, ['paste'])
})

test('an edit after the late exact frame is caught by the final recheck before Enter', () => {
  const edited = frame([...EDITOR_ROWS.slice(0, 2), '  contextLifecycleAction clear. Await runtime reset.'])
  const p = pane({ afterPaste: [TWO_ROWS, TWO_ROWS, EXACT, edited] })
  const error = refusal(p)
  assert.equal(error.diagnostic.reason, 'prompt_ownership_changed')
  assert.deepEqual(p.writes, ['paste'])
})

test('a later submit-only redrive of the late exact frame still writes nothing', () => {
  const p = pane({ afterPaste: [], initial: EXACT })
  assert.throws(() => p.deliver(true), (error: unknown) =>
    error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'prompt_insertion_unverified')
  assert.deepEqual(p.writes, [])
})

test('the recorded attempts carry no pane text', () => {
  const p = pane({ afterPaste: [frame([...EDITOR_ROWS.slice(0, 2), '  operator secret words'])] })
  const attempts = JSON.stringify(refusal(p).diagnostic.attempts)
  for (const fragment of ['operator secret', 'contextLifecycle', 'codorq-compact']) assert.ok(!attempts.includes(fragment), fragment)
})
