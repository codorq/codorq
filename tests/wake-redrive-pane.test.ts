import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyPaneForRedrive,
  hasNativeDecisionDialogInPane,
  hasReceptiveComposerInPane,
  inspectPaneInput,
  observeAgentWorkInPane,
  probePaneForRedrive,
  type PaneRedriveFacts,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'
import { decideWakeRedrive, type WakeRedriveInput } from '../src/core/wake-submission.js'

const PROMPT = 'codorq-wake: automated runtime check-in (not operator-typed) - run workspace_my_work, then resume assigned work'

function classify(lines: string[], prompt = PROMPT): PaneRedriveFacts {
  return classifyPaneForRedrive({ lines, styledLines: null }, prompt)
}

function readable(facts: PaneRedriveFacts): Extract<PaneRedriveFacts, { readable: true }> {
  assert.equal(facts.readable, true, 'expected a readable pane')
  return facts as Extract<PaneRedriveFacts, { readable: true }>
}

/** A Claude-shaped pane whose input box holds `content`. */
function boxed(content: string, opts: { above?: string[]; footer?: string } = {}): string[] {
  const width = 78
  const body = `\u2502 > ${content}`
  return [
    ...(opts.above ?? ['\u273b previous agent output']),
    `\u256d${'\u2500'.repeat(width)}\u256e`,
    `${body}${' '.repeat(Math.max(1, width + 1 - body.length))}\u2502`,
    `\u2570${'\u2500'.repeat(width)}\u256f`,
    `  ${opts.footer ?? '? for shortcuts'}`,
    ''
  ]
}

test('a composer holding exactly the injected prompt is the one classification that may proceed', () => {
  const facts = readable(classify(boxed(PROMPT)))
  assert.equal(facts.composer, 'exact_prompt')
  assert.equal(facts.busy, false)
  assert.equal(facts.modal, false)
  // Our own prompt must NOT be reported as operator typing, or every redrive refuses and the
  // whole slice is dead code.
  assert.equal(facts.userInput, false)
})

test('a prompt rendered truncated by a narrow input box still reads as exactly our prompt', () => {
  const visible = PROMPT.slice(0, 48)
  const facts = readable(classify(boxed(visible)))
  assert.equal(facts.composer, 'exact_prompt')
})

test('operator text appended to our prompt breaks containment and is not exact', () => {
  const facts = readable(classify(boxed(`${PROMPT} and also rebase main`)))
  assert.notEqual(facts.composer, 'exact_prompt')
  assert.equal(facts.composer, 'other_content')
  assert.equal(facts.userInput, true)
})

test('a truncated render of a DIFFERENT wake prompt is not treated as ours', () => {
  const facts = readable(classify(boxed('codorq-wake: something else entirely')))
  assert.notEqual(facts.composer, 'exact_prompt')
})

test('operator typing in the composer is user input, not our prompt', () => {
  const facts = readable(classify(boxed('fix the dispatcher bug')))
  assert.equal(facts.composer, 'other_content')
  assert.equal(facts.userInput, true)
  assert.equal(decideWakeRedrive(inputFrom(facts)).action, 'refuse')
})

test('an empty composer is prompt_absent, never a redrive', () => {
  const facts = readable(classify(boxed('')))
  assert.equal(facts.composer, 'empty')
  assert.equal(facts.userInput, false)
  assert.deepEqual(decideWakeRedrive(inputFrom(facts)), { action: 'refuse', reason: 'prompt_absent' })
})

test('a queued prompt is classified queued, not exact -- Enter would double-drive the turn', () => {
  const facts = readable(classify(boxed('', {
    above: ['\u273b previous agent output', '  Press up to edit queued messages', PROMPT]
  })))
  assert.equal(facts.composer, 'queued')
  assert.deepEqual(decideWakeRedrive(inputFrom(facts)), { action: 'refuse', reason: 'queued_prompt_stale' })
})

test('the older queued-marker wording is recognised too', () => {
  const facts = readable(classify(boxed('', {
    above: ['Messages to be submitted after next tool call', PROMPT]
  })))
  assert.equal(facts.composer, 'queued')
})

test('our prompt in the box wins over an older wake queued above it', () => {
  // Both are present. Enter submits what is IN the box, so that is what must be classified.
  const facts = readable(classify(boxed(PROMPT, {
    above: ['  Press up to edit queued messages', 'codorq-wake: an earlier nudge']
  })))
  assert.equal(facts.composer, 'exact_prompt')
})

test('a spinner directly above the input box is busy and refuses', () => {
  const facts = readable(classify(boxed(PROMPT, { above: ['\u2726 Undulating\u2026'] })))
  assert.equal(facts.busy, true)
  assert.deepEqual(decideWakeRedrive(inputFrom(facts)), { action: 'refuse', reason: 'busy_turn' })
})

test('a finished turn left in scrollback is not busy', () => {
  // The carve-out that cost task b8611307: a settled pane whose history still shows a status row.
  const facts = readable(classify(boxed(PROMPT, {
    above: ['\u2726 Running 1 shell command\u2026', '', 'done, all 12 tests pass']
  })))
  assert.equal(facts.busy, false)
  assert.equal(facts.composer, 'exact_prompt')
})

test('a readable pane with no input box at all refuses rather than guessing', () => {
  const facts = readable(classify([
    'Do you want to proceed?',
    '  1. Yes',
    '  2. No, and tell Claude what to do differently',
    ''
  ]))
  assert.equal(facts.composer, 'empty')
  assert.equal(decideWakeRedrive(inputFrom(facts)).action, 'refuse')
})

test('a probe failure is unreadable and carries no fabricated liveness', () => {
  const failing: TmuxRunner = () => ({ status: 1, stdout: '', stderr: 'no such pane' })
  const facts = probePaneForRedrive('%9', PROMPT, failing)
  assert.equal(facts.readable, false)
  // The union is the guarantee: there is no unreadable value that also says busy:false.
  assert.equal('busy' in facts, false)
})

test('probePaneForRedrive falls back to the plain capture when styling is unavailable', () => {
  const runner: TmuxRunner = (args) => {
    if (args.includes('-e')) return { status: 1, stdout: '', stderr: 'no styling' }
    return { status: 0, stdout: boxed(PROMPT).join('\n'), stderr: '' }
  }
  const facts = readable(probePaneForRedrive('%1', PROMPT, runner))
  assert.equal(facts.composer, 'exact_prompt')
})

test('a dim ghost suggestion is not operator typing', () => {
  // The bright-vs-dim discrimination behind task b811c304: text that merely READS like a
  // suggestion must be judged by its SGR attributes, not its wording.
  const plain = boxed('Try "fix the dispatcher bug"')
  const styled = plain.map((line) =>
    line.includes('Try') ? line.replace('Try', '\u001b[2mTry').concat('\u001b[0m') : line)
  const facts = readable(classifyPaneForRedrive({ lines: plain, styledLines: styled }, PROMPT))
  assert.equal(facts.userInput, false)
})

test('an unreadable composer fails CLOSED for a keystroke', () => {
  assert.deepEqual(
    decideWakeRedrive({ ...baseInput, composer: 'unreadable' }),
    { action: 'refuse', reason: 'probe_failed' }
  )
})

const baseInput: WakeRedriveInput = {
  state: 'inserted',
  composer: 'exact_prompt',
  busy: false,
  modal: false,
  userInput: false,
  bindingUnchanged: true,
  identityUnchanged: true,
  ackWindowElapsed: true
}

/**
 * The same mapping the service performs, so these tests exercise the real composition of
 * classifier and decision core rather than a hand-built input that could drift from it.
 */
function inputFrom(facts: Extract<PaneRedriveFacts, { readable: true }>): WakeRedriveInput {
  return { ...baseInput, composer: facts.composer, busy: facts.busy, modal: facts.modal, userInput: facts.userInput }
}

test('the exact-prompt idle pane end to end produces the single Enter', () => {
  const facts = readable(classify(boxed(PROMPT)))
  assert.deepEqual(decideWakeRedrive(inputFrom(facts)), { action: 'redrive', keys: 'enter_only' })
})

// QA 66cf976e: the delivery guard for native decision dialogs refuses only the dialog shape.
test('hasNativeDecisionDialogInPane recognises the choice dialog and nothing receptive', () => {
  const pane = (lines: string[]): TmuxRunner => () => ({ status: 0, stdout: lines.join('\n'), stderr: '' })
  assert.equal(hasNativeDecisionDialogInPane('%1', pane([
    'Do you want to proceed?',
    '❯ 1. Yes',
    '  2. No, and tell Claude what to do differently',
    ''
  ])), true)
  assert.equal(hasNativeDecisionDialogInPane('%1', pane(boxed(''))), false, 'an idle input box')
  assert.equal(hasNativeDecisionDialogInPane('%1', pane(boxed('', { above: ['Plan:', '1. Read the file', '2. Fix the bug'] }))), false,
    'numbered agent output above a visible input box')
  assert.equal(hasNativeDecisionDialogInPane('%1', pane([''])), false, 'a blank capture')
  assert.equal(hasNativeDecisionDialogInPane('%1', () => ({ status: 1, stdout: '', stderr: 'no such pane' })), false, 'a failed probe')
  assert.equal(hasNativeDecisionDialogInPane('%1', pane([
    'Allow this command?',
    '> 1. Allow once',
    '  2. Deny',
    ''
  ])), true, 'genuine numbered choice dialog with > marker')
})

// Task 102303f8: verbatim %74 Antigravity pane capture after a completed turn whose output ends
// with a numbered list, followed by an empty ">" composer (no trailing space after capture-pane).
test('idle Antigravity pane with numbered output and bare > composer is wake-safe', () => {
  const rule = '─'.repeat(106)
  const capture = [
    '  ### r2 Qualification Updates',
    '',
    '  1. Added real non-filesystem descriptor (os.pipe() read end) flistxattr and acl_get_fd_np checks',
    '  recording actual macOS errno and asserting DarwinMetadataError.',
    '  2. Recorded raw_xattrs for each clean entry in the JSON report before clean-case assertions.',
    '  3. Closed root_fd before scoped shutil.rmtree(tmp_dir).',
    '',
    '  Verified with /usr/bin/python3 -I -B ast.parse (exit 0) and shasum -a 256 -c SHA256SUMS (exit 0), and',
    '  reported to workspace/codorq-runtime/lead via channel_post (4f414939-daf8-4365-a7b4-2886647d7678).',
    '',
    rule,
    '>',
    rule,
    '? for shortcuts                                                          auto · Gemini 4 Hydrogen · medium',
    ''
  ]
  const runner: TmuxRunner = () => ({ status: 0, stdout: capture.join('\n'), stderr: '' })
  assert.equal(hasNativeDecisionDialogInPane('%74', runner), false)
  assert.equal(hasReceptiveComposerInPane('%74', runner), true)
  assert.equal(observeAgentWorkInPane('%74', runner, { family: 'antigravity', tmuxPaneId: '%74' }), 'idle')
  assert.equal(inspectPaneInput('%74', runner).status, 'empty')
})
