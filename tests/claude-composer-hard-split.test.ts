import assert from 'node:assert/strict'
import test from 'node:test'
import {
  probePaneForRedrive, sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

// Task d37f46e5. On 2026-11-27 at 10:35 UTC the soft compact directive for cl-codorq-gamma (%80,
// 40 columns) failed with prompt_insertion_unverified after paste and paste_verify; no Enter was
// sent. The composer rows below are byte captures (`capture-pane -p -J`, trailing padding removed)
// from an isolated Claude Code 2.1.332 in a private tmux server, after pasting the same text the
// runtime pasted. In 39 and 40 columns, Claude splits the 37-character cycle id token mid-word, which
// a words-only wrap model can never reproduce.
const COMPACT = 'codorq-compact: 42% — capture_checkpoint per Codorq skill; contextLifecycleCycleId 769829e9-1a84-4523-b9b2-b3e965725f8d, contextLifecycleAction compact. Await runtime reset.'

const CAPTURED: Record<string, { columns: number; text: string; rows: string[] }> = {
  compact40: {
    columns: 40,
    text: COMPACT,
    rows: [
      '❯ codorq-compact: 42% —',
      '  capture_checkpoint per Codorq skill;',
      '  contextLifecycleCycleId 769829e9-1a',
      '  84-4523-b9b2-b3e965725f8d,',
      '  contextLifecycleAction compact.',
      '  Await runtime reset.'
    ]
  },
  compact39: {
    columns: 39,
    text: COMPACT,
    rows: [
      '❯ codorq-compact: 42% —',
      '  capture_checkpoint per Codorq',
      '  skill; contextLifecycleCycleId 7698',
      '  29e9-1a84-4523-b9b2-b3e965725f8d,',
      '  contextLifecycleAction compact.',
      '  Await runtime reset.'
    ]
  },
  compact41: {
    columns: 41,
    text: COMPACT,
    rows: [
      '❯ codorq-compact: 42% —',
      '  capture_checkpoint per Codorq skill;',
      '  contextLifecycleCycleId',
      '  769829e9-1a84-4523-b9b2-b3e965725f8d,',
      '  contextLifecycleAction compact.',
      '  Await runtime reset.'
    ]
  },
  compact61: {
    columns: 61,
    text: COMPACT,
    rows: [
      '❯ codorq-compact: 42% — capture_checkpoint per Codorq',
      '  skill; contextLifecycleCycleId',
      '  769829e9-1a84-4523-b9b2-b3e965725f8d,',
      '  contextLifecycleAction compact. Await runtime reset.'
    ]
  },
  longWordAfterShortWord: {
    columns: 40,
    text: `aa ${'b'.repeat(60)} cc`,
    rows: [`❯ aa ${'b'.repeat(33)}`, `  ${'b'.repeat(27)} cc`]
  },
  idAfterLongWord: {
    columns: 40,
    text: `${'a'.repeat(23)} 769829e9-1a84-4523-b9b2-b3e965725f8d, cc`,
    rows: [`❯ ${'a'.repeat(23)} 769829e9-1a8`, '  4-4523-b9b2-b3e965725f8d, cc']
  },
  idAfterShortWord: {
    columns: 40,
    text: 'aa 769829e9-1a84-4523-b9b2-b3e965725f8d, cc',
    rows: ['❯ aa 769829e9-1a84-4523-b9b2-b3e965725', '  f8d, cc']
  },
  wordOneOverWidth: {
    columns: 40,
    text: `${'x'.repeat(37)} yy`,
    rows: [`❯ ${'x'.repeat(36)}`, '  x yy']
  }
}

const FOOTER = ['  [Opus 5.5] 📁 codorq | 🌿 main', '  ⏵⏵ auto mode on (shift+tab to cycle)']

function frame(columns: number, rows: string[], transcript = ['✻ Prior turn ended.']): string {
  const rule = '─'.repeat(columns)
  return [...transcript, rule, ...rows.map(row => row.padEnd(columns)), rule, ...FOOTER, ''].join('\n')
}

function pane(columns: number, pasted: string, options: { screen?: string; submitted?: string[] } = {}) {
  const writes: string[] = []
  let screen = options.screen ?? frame(columns, ['❯ '])
  const runner: TmuxRunner = args => {
    let stdout = ''
    if (args[0] === 'capture-pane') stdout = screen
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) stdout = '0'
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) stdout = 'claude'
    if (args[0] === 'display-message' && args.includes('#{pane_width}')) stdout = String(columns)
    if (args[0] === 'paste-buffer') {
      writes.push('paste')
      screen = pasted
    }
    if (args[0] === 'send-keys') {
      writes.push(args.at(-1) ?? '')
      screen = frame(columns, ['❯ '], [...(options.submitted ?? []).map(row => row.replace(/^❯/, '>')), '✻ Working…'])
    }
    return { status: 0, stdout, stderr: '' }
  }
  return { runner, writes }
}

const deliver = (p: ReturnType<typeof pane>, prompt: string) =>
  sendTextToTargetWithEnterVerification('%900080', prompt, p.runner, { family: 'claude', claudeCheckpointInstruction: true, settleMs: 0 })

const refusedUnverified = (error: unknown) =>
  error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'prompt_insertion_unverified'

for (const [name, captured] of Object.entries(CAPTURED)) {
  test(`captured Claude composer (${name}, ${captured.columns} columns) is the runtime's own paste and is submitted once`, () => {
    const p = pane(captured.columns, frame(captured.columns, captured.rows), { submitted: captured.rows })
    assert.equal(deliver(p, captured.text).status, 'delivered')
    assert.deepEqual(p.writes, ['paste', 'C-m'])
  })
}

test('the 40-column incident: the split cycle id differing from the runtime prompt grants no Enter', () => {
  const rows = CAPTURED.compact40.rows
  for (const [name, changed] of Object.entries({
    // The same characters split one column earlier, as an operator line break would leave them.
    splitElsewhere: [rows[0], rows[1], '  contextLifecycleCycleId 769829e9-1', '  a84-4523-b9b2-b3e965725f8d,', ...rows.slice(4)],
    editedId: [rows[0], rows[1], rows[2], '  84-4523-b9b2-b3e965725f8e,', ...rows.slice(4)],
    joinedRows: [rows[0], rows[1], '  contextLifecycleCycleId 769829e9-1a84-4523-b9b2-b3e965725f8d,', ...rows.slice(4)],
    extraRow: [...rows, '  keep this draft'],
    missingRow: rows.slice(0, -1)
  })) {
    const p = pane(40, frame(40, changed))
    assert.throws(() => deliver(p, COMPACT), refusedUnverified, name)
    assert.deepEqual(p.writes, ['paste'], `${name} is pasted once and never submitted`)
  }
})

test('the split frame read in another pane width grants no Enter', () => {
  for (const columns of [39, 41]) {
    const p = pane(columns, frame(40, CAPTURED.compact40.rows))
    assert.throws(() => deliver(p, COMPACT), refusedUnverified, `${columns} columns`)
    assert.deepEqual(p.writes, ['paste'])
  }
})

test('a delayed redrive still never takes the split rows as its own and writes nothing', () => {
  const split = frame(40, CAPTURED.compact40.rows)
  const observed = probePaneForRedrive('%900080', COMPACT, () => ({ status: 0, stdout: split, stderr: '' }), { strictPrompt: true, claudeComposer: true })
  assert.equal(observed.readable && observed.composer, 'other_content')
  assert.equal(observed.readable && observed.userInput, true)

  const p = pane(40, split, { screen: split })
  assert.throws(() => sendTextToTargetWithEnterVerification('%900080', COMPACT, p.runner, {
    family: 'claude', claudeRoutineWake: {}, refuseSubmitWhileBusy: true, settleMs: 0, submitOnly: true
  }), refusedUnverified)
  assert.deepEqual(p.writes, [])
})
