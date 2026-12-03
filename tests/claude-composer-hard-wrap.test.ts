import assert from 'node:assert/strict'
import test from 'node:test'
import {
  probePaneForRedrive, sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'

// Task 94088f41. Live Claude panes run in the alternate screen, where Claude hard-wraps its own
// composer and `capture-pane -J` joins nothing. A runtime prompt longer than one composer row was
// therefore read as foreign content and never submitted: alpha %81 at 05:51 (74 columns) and the
// lead %80 at 06:21 (101 columns, every row visible, no clip). Rows are the runtime's own prompt
// only on a fresh paste, when wrapping it at the pane width read for that paste reproduces them
// exactly. Rows cannot tell a renderer wrap from an editor newline, so a delayed redrive never
// treats them as its own.
const FOOTER = ['  [Opus 5] 📁 codorq | 🌿 main', '  ⏵⏵ auto mode on (shift+tab to cycle)']

function frame(columns: number, rows: string[], transcript = ['✻ Prior turn ended.']): string {
  const rule = '─'.repeat(columns)
  return [...transcript, rule, ...rows, rule, ...FOOTER, ''].join('\n')
}

// Claude's composer text width: the pane less the "❯ " marker and a one-column right margin.
function composerRows(prompt: string, columns: number): string[] {
  const width = columns - 3
  const rows: string[] = []
  for (const word of prompt.split(' ')) {
    const last = rows.at(-1)
    if (last !== undefined && last.length + 1 + word.length <= width) rows[rows.length - 1] = `${last} ${word}`
    else rows.push(word)
  }
  return rows.map((row, index) => `${index === 0 ? '❯ ' : '  '}${row}`)
}

function pane(columns: number, pasted: (prompt: string) => string, options: { screen?: string; paneWidth?: string } = {}) {
  const keys: string[] = []
  const writes: string[] = []
  let buffer = ''
  let screen = options.screen ?? frame(columns, ['❯ '])
  const runner: TmuxRunner = args => {
    let stdout = ''
    if (args[0] === 'capture-pane') stdout = screen
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) stdout = '0'
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) stdout = 'claude'
    if (args[0] === 'display-message' && args.includes('#{pane_width}')) stdout = options.paneWidth ?? String(columns)
    if (args[0] === 'set-buffer') buffer = args[4]
    if (args[0] === 'paste-buffer') {
      writes.push('paste')
      screen = pasted(buffer)
    }
    if (args[0] === 'send-keys') {
      keys.push(args.at(-1) ?? '')
      writes.push(args.at(-1) ?? '')
      screen = frame(columns, ['❯ '], [...composerRows(buffer, columns).map(row => row.replace(/^❯/, '>')), '✻ Working…'])
    }
    return { status: 0, stdout, stderr: '' }
  }
  return { runner, keys, writes }
}

const deliver = (p: ReturnType<typeof pane>, prompt: string) =>
  sendTextToTargetWithEnterVerification('%900080', prompt, p.runner, { family: 'claude', claudeCheckpointInstruction: true, settleMs: 0 })

// The inserted-wake recovery's own Claude submit-only call (service.ts).
const redrive = (p: ReturnType<typeof pane>, prompt: string) =>
  sendTextToTargetWithEnterVerification('%900080', prompt, p.runner, {
    family: 'claude', claudeRoutineWake: {}, refuseSubmitWhileBusy: true, settleMs: 0, submitOnly: true
  })

// The soft compact directive the runtime sent at 06:21 had this shape (main 8ddc53bc wording);
// the cycle id and percentage are reconstructed.
const LEAD_0621 = 'codorq-compact: 52% — capture_checkpoint and memory_post_status per Codorq skill. Use actorAgentId=CODORQ_AGENT_ID, contextLifecycleCycleId "5b0e3c9a-6f1d-4a27-9c43-2d8e7f10a6b4", contextLifecycleAction "compact". Verify perAgentCheckpoint=written, contextLifecycle.status=ready. Await runtime reset.'

test('lead 06:21: a directive Claude wraps over several rows of a 101-column pane delivers and submits once', () => {
  assert.ok(composerRows(LEAD_0621, 101).length > 1, 'the fixture wraps')
  const p = pane(101, prompt => frame(101, composerRows(prompt, 101)))
  assert.equal(deliver(p, LEAD_0621).status, 'delivered')
  assert.deepEqual(p.keys, ['C-m'])
})

test('a wrapped composer that differs from the runtime prompt in any row grants no Enter', () => {
  const rows = composerRows(LEAD_0621, 101)
  for (const [name, changed] of Object.entries({
    editedRow: [rows[0], `${rows[1]} please`, ...rows.slice(2)],
    extraRow: [...rows, '  keep this draft'],
    missingRow: rows.slice(0, -1),
    // The same words broken at other places, as operator line breaks would leave them.
    otherBreaks: composerRows(LEAD_0621, 70)
  })) {
    const p = pane(101, () => frame(101, changed))
    assert.throws(() => deliver(p, LEAD_0621), (error: unknown) => error instanceof TmuxDeliveryFailed &&
      error.diagnostic.reason === 'prompt_insertion_unverified', name)
    assert.deepEqual(p.keys, [], `${name} is never submitted`)
  }
})

test('a fresh paste without a verified pane width, or into a resized pane, grants no Enter for wrapped rows', () => {
  for (const [name, paneWidth] of Object.entries({ unreadable: '', notANumber: '101x', resized: '120' })) {
    const p = pane(101, prompt => frame(101, composerRows(prompt, 101)), { paneWidth })
    assert.throws(() => deliver(p, LEAD_0621), (error: unknown) => error instanceof TmuxDeliveryFailed &&
      error.diagnostic.reason === 'prompt_insertion_unverified', name)
    assert.deepEqual(p.keys, [], `${name} is never submitted`)
  }
})

test('a delayed redrive never takes wrapped rows as its own prompt and writes nothing', () => {
  // The exact wrap of the runtime's prompt is the strongest case: an earlier paste left it, or the
  // operator typed the same words with newlines. Rows cannot tell these apart.
  const wrapped = frame(101, composerRows(LEAD_0621, 101))
  const observed = probePaneForRedrive('%900080', LEAD_0621, () => ({ status: 0, stdout: wrapped, stderr: '' }), { strictPrompt: true, claudeComposer: true })
  assert.equal(observed.readable && observed.composer, 'other_content')
  assert.equal(observed.readable && observed.userInput, true, 'the recovery takes its operator-content alert path')

  const p = pane(101, () => { throw new Error('a redrive never pastes') }, { screen: wrapped })
  assert.throws(() => redrive(p, LEAD_0621), (error: unknown) => error instanceof TmuxDeliveryFailed &&
    error.diagnostic.reason === 'prompt_insertion_unverified')
  assert.deepEqual(p.writes, [])
})

test('alpha 05:51: a clipped 74-column composer stays refused', () => {
  const p = pane(74, prompt => frame(74, ['  ↑ 1 more', ...composerRows(prompt, 74).slice(1)]))
  assert.throws(() => deliver(p, LEAD_0621), (error: unknown) => error instanceof TmuxDeliveryFailed &&
    error.diagnostic.reason === 'prompt_insertion_unverified')
  assert.deepEqual(p.keys, [])
})
