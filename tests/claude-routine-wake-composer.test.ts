import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { AUTOMATED_WAKE_PROMPT, MemoryService, VERBOSE_AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import {
  probePaneForRedrive, sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const RULE = '─'.repeat(62)
const FOOTER = [' [Claude Opus] · codorq', ' ███░░░░ 38% | 380K/1M', ' ⏵⏵ auto mode on (shift+tab to cycle)']
const frame = (composer: string[], transcript = ['⏺ Prior turn ended.', '']) =>
  [...transcript, RULE, ...composer, RULE, ...FOOTER, ''].join('\n')
const idle = frame(['❯ '])
// Reconstructed fixture for the incident shape, with viewport overflow above and
// below the visible portion of an occupied composer.
const scrolled = frame([
  '  ↑ 12 more lines',
  '  check-incodorq-wake: check-incodorq-wake:',
  '  check-incodorq-wake: check-incodorq-wake:',
  '  ↓ 3 more lines'
])

function paneRunner(screen = idle) {
  const writes: string[] = []
  const preparedBuffers: string[] = []
  const deletedBuffers: string[] = []
  let buffer = ''
  let paste = (prompt: string) => frame([`❯ ${prompt}`])
  let submit = () => frame(['❯ '], [`> ${buffer}`, '✻ Working…'])
  let mode: ReturnType<TmuxRunner> = { status: 0, stdout: '0', stderr: '' }
  let capture = (current: string, _joinWrappedLines: boolean) => current
  let onBufferPrepared = () => {}
  const runner: TmuxRunner = args => {
    let stdout = ''
    if (args[0] === 'capture-pane') stdout = capture(screen, args.includes('-J'))
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) return mode
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) stdout = 'claude'
    if (args[0] === 'set-buffer') {
      writes.push('buffer')
      preparedBuffers.push(args[2])
      buffer = args[4]
      onBufferPrepared()
    }
    if (args[0] === 'delete-buffer') deletedBuffers.push(args[2])
    if (args[0] === 'paste-buffer') {
      writes.push('paste')
      screen = paste(buffer)
    }
    if (args[0] === 'send-keys') {
      writes.push(args.at(-1) ?? 'key')
      screen = submit()
    }
    return { status: 0, stdout, stderr: '' }
  }
  return {
    runner,
    writes,
    preparedBuffers,
    deletedBuffers,
    get screen() { return screen },
    set screen(value) { screen = value },
    set mode(value: ReturnType<TmuxRunner>) { mode = value },
    set copyMode(value: boolean) { mode = { status: 0, stdout: value ? '1' : '0', stderr: '' } },
    set capture(value: typeof capture) { capture = value },
    set onBufferPrepared(value: typeof onBufferPrepared) { onBufferPrepared = value },
    set paste(value: typeof paste) { paste = value },
    set submit(value: typeof submit) { submit = value }
  }
}

function deliver(pane: ReturnType<typeof paneRunner>, prompt = AUTOMATED_WAKE_PROMPT, submitOnly = false) {
  return sendTextToTargetWithEnterVerification('%28', prompt, pane.runner, {
    family: 'claude', claudeRoutineWake: {}, refuseSubmitWhileBusy: true, settleMs: 0, submitOnly
  })
}

for (const [name, screen] of Object.entries({
  scrolled,
  duplicate: frame([`❯ ${AUTOMATED_WAKE_PROMPT}${AUTOMATED_WAKE_PROMPT}`]),
  wrappedDraft: frame(['❯ Try changing this', '  once I finish my note']),
  clippedPrompt: frame(['❯ ', '  ↑ 2 more lines']),
  paused: 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n',
  history: `${idle}\nTranscript continued without a current composer`
})) {
  test(`routine wake refuses a ${name} Claude frame without modifying it`, () => {
    const pane = paneRunner(screen)
    assert.throws(() => deliver(pane), (error: unknown) =>
      error instanceof TmuxDeliveryFailed &&
      ['target_claude_composer_occupied', 'target_claude_composer_unverified'].includes(error.diagnostic.reason))
    assert.deepEqual(pane.writes, [])
    assert.equal(pane.screen, screen)
  })
}

test('routine Claude wake leaves copy mode alone', () => {
  const pane = paneRunner()
  pane.copyMode = true
  assert.throws(() => deliver(pane), (error: unknown) =>
    error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'target_in_copy_mode')
  assert.deepEqual(pane.writes, [])
})

test('typing during buffer preparation preserves the draft and cleans the owned buffer before any paste', () => {
  const pane = paneRunner()
  const draft = frame(['❯ Synthetic operator note awaiting revision. '])
  pane.onBufferPrepared = () => { pane.screen = draft }
  let pasteAttempts = 0
  assert.throws(() => sendTextToTargetWithEnterVerification('%28', AUTOMATED_WAKE_PROMPT, pane.runner, {
    family: 'claude',
    claudeRoutineWake: { onPaste: () => { pasteAttempts++ } },
    refuseSubmitWhileBusy: true,
    settleMs: 0
  }), (error: unknown) => error instanceof TmuxDeliveryFailed &&
    error.diagnostic.reason === 'target_claude_composer_occupied')
  assert.equal(pasteAttempts, 0)
  assert.deepEqual(pane.writes, ['buffer'])
  assert.equal(pane.preparedBuffers.length, 1)
  assert.deepEqual(pane.deletedBuffers, pane.preparedBuffers)
  assert.equal(pane.screen, draft)
  assert.throws(() => deliver(pane), TmuxDeliveryFailed)
  assert.deepEqual(pane.writes, ['buffer'])
  assert.equal(pane.screen, draft)
})

test('routine Claude wake refuses copy mode entered during buffer preparation', () => {
  const pane = paneRunner()
  pane.onBufferPrepared = () => { pane.copyMode = true }
  assert.throws(() => deliver(pane), (error: unknown) =>
    error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'target_in_copy_mode')
  assert.deepEqual(pane.writes, ['buffer'])
  assert.equal(pane.preparedBuffers.length, 1)
  assert.deepEqual(pane.deletedBuffers, pane.preparedBuffers)
})

test('a terminal soft wrap joined by tmux in a narrow Claude composer is submitted once', () => {
  const width = 18
  const rule = '─'.repeat(width)
  const narrowFrame = (...rows: string[]) => [rule, ...rows, rule, '  ? for shortcuts', ''].join('\n')
  const line = `❯ ${AUTOMATED_WAKE_PROMPT}`
  const physicalRows = narrowFrame(line.slice(0, width), line.slice(width))
  const pane = paneRunner(narrowFrame('❯ '))
  pane.paste = () => physicalRows
  pane.capture = (current, joinWrappedLines) => current === physicalRows && joinWrappedLines ? narrowFrame(line) : current
  const delivery = deliver(pane)
  assert.equal(delivery.status, 'delivered')
  assert.deepEqual(pane.writes, ['buffer', 'paste', 'C-m'])
})

test('a Claude line break between words or inside a token never grants Enter', () => {
  for (const screen of [
    frame(['❯ codorq-wake:', '  check-in']),
    frame(['❯ codorq-wa', '  ke: check-in'])
  ]) {
    for (const submitOnly of [false, true]) {
      const pane = paneRunner(submitOnly ? screen : idle)
      pane.paste = () => screen
      assert.throws(() => deliver(pane, AUTOMATED_WAKE_PROMPT, submitOnly), (error: unknown) =>
        error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'prompt_insertion_unverified')
      assert.deepEqual(pane.writes, submitOnly ? [] : ['buffer', 'paste'])
      assert.equal(pane.screen, screen)
    }
  }
})

test('Claude Enter requires a successful inactive mode read after paste and during recovery', () => {
  const exact = frame([`❯ ${AUTOMATED_WAKE_PROMPT}`])
  for (const { mode, reason } of [
    { mode: { status: 0, stdout: '1', stderr: '' }, reason: 'target_in_copy_mode' },
    { mode: { status: 1, stdout: '0', stderr: 'unavailable' }, reason: 'target_claude_composer_unverified' },
    { mode: { status: 0, stdout: '', stderr: '' }, reason: 'target_claude_composer_unverified' },
    { mode: { status: 0, stdout: 'unknown', stderr: '' }, reason: 'target_claude_composer_unverified' }
  ]) {
    for (const submitOnly of [false, true]) {
      const pane = paneRunner(submitOnly ? exact : idle)
      if (submitOnly) pane.mode = mode
      pane.paste = () => {
        pane.mode = mode
        return exact
      }
      assert.throws(() => deliver(pane, AUTOMATED_WAKE_PROMPT, submitOnly), (error: unknown) =>
        error instanceof TmuxDeliveryFailed && error.diagnostic.reason === reason)
      assert.deepEqual(pane.writes, submitOnly ? [] : ['buffer', 'paste'])
      assert.equal(pane.screen, exact)
    }
  }
})

test('a scrolled or edited post-paste Claude frame grants no Enter', () => {
  for (const screen of [scrolled, frame([`❯ ${AUTOMATED_WAKE_PROMPT}`, '  keep this draft'])]) {
    const pane = paneRunner()
    pane.paste = () => screen
    assert.throws(() => deliver(pane), (error: unknown) =>
      error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'prompt_insertion_unverified')
    assert.deepEqual(pane.writes, ['buffer', 'paste'])
    assert.equal(pane.screen, screen)
  }
})

test('the owned Claude submit-only primitive requires the intact prompt and sends at most one key', () => {
  const exact = frame([`❯ ${AUTOMATED_WAKE_PROMPT}`])
  const pane = paneRunner(exact)
  pane.submit = () => exact
  assert.throws(() => deliver(pane, AUTOMATED_WAKE_PROMPT, true), TmuxDeliveryFailed)
  assert.deepEqual(pane.writes, ['C-m'])
  for (const screen of [
    scrolled, frame(['❯ codorq-wake: check-i']), frame(['❯ codorq-wake:  check-in']), idle
  ]) {
    const edited = paneRunner(screen)
    assert.throws(() => deliver(edited, AUTOMATED_WAKE_PROMPT, true), TmuxDeliveryFailed)
    assert.deepEqual(edited.writes, [])
    assert.equal(edited.screen, screen)
  }
})

test('Claude recovery keeps the joined -J capture even when the styled capture is unavailable', () => {
  const captures: string[][] = []
  const runner: TmuxRunner = args => {
    captures.push([...args])
    if (args.includes('-e')) return { status: 1, stdout: '', stderr: 'unavailable' }
    const rows = args.includes('-J') ? [`❯ ${AUTOMATED_WAKE_PROMPT}`] : [`❯ ${AUTOMATED_WAKE_PROMPT.slice(0, 20)}`, AUTOMATED_WAKE_PROMPT.slice(20)]
    return { status: 0, stdout: frame(rows), stderr: '' }
  }
  const observed = probePaneForRedrive('%28', AUTOMATED_WAKE_PROMPT, runner, { claudeComposer: true })
  assert.equal(captures.length, 2)
  assert.ok(captures.every(args => args.includes('-J')))
  assert.equal(observed.readable && observed.composer, 'exact_prompt')
})

// A synthetic 74-column Claude composer. The prompt contains ❯ followed by U+00A0 and right padding.
const LIVE_BUSY_ROWS = [
  '✽ Manifesting… (12s · ↓ 1.2k tokens · thought for 2s)                     ',
  '  bash blocked by auto mode ·… · ✘ Auto-update failed · Run claude doct…  ',
  '──────────────────────────────────────────────────────────────────────────',
  '❯                                                                         ',
  '──────────────────────────────────────────────────────────────────────────',
  '   [Opus 5.5] 📁 sample | 🌿 docs/example-layout ~…   ',
  '   ███░░░░░░░ 22% | 220K/1M | ⏱️ 8m 12s',
  '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt   '
]
const LIVE_PROMPT_ROW = LIVE_BUSY_ROWS[3]
const livePad = (text: string) => text.padEnd(LIVE_PROMPT_ROW.length, ' ')
// The idle frame is the same capture without the turn's spinner, notice row and interrupt hint.
const LIVE_IDLE_ROWS = LIVE_BUSY_ROWS.slice(2).map(row => row.replace(' · esc to interrupt', ''))
const liveFrame = (composer: string[], rows = LIVE_IDLE_ROWS) =>
  ['⏺ Prior turn ended.', '', rows[0], ...composer, ...rows.slice(2), ''].join('\n')
const liveIdle = liveFrame([LIVE_PROMPT_ROW])
const liveBusy = [...LIVE_BUSY_ROWS, ''].join('\n')
const classifyLive = (screen: string, prompt = AUTOMATED_WAKE_PROMPT) =>
  probePaneForRedrive('%28', prompt, () => ({ status: 0, stdout: screen, stderr: '' }), { claudeComposer: true })

test('the live prompt row is ❯ + U+00A0 + right padding, byte for byte', () => {
  assert.deepEqual([...Buffer.from(LIVE_PROMPT_ROW.slice(0, 4))], [0xe2, 0x9d, 0xaf, 0xc2, 0xa0, 0x20, 0x20])
  assert.equal(LIVE_PROMPT_ROW.length, 74)
})

test('a live idle Claude composer reads empty and receives the routine wake', () => {
  assert.deepEqual(classifyLive(liveIdle), { readable: true, composer: 'empty', busy: false, modal: false, userInput: false })
  const pane = paneRunner(liveIdle)
  pane.paste = prompt => liveFrame([livePad(`❯ ${prompt}`)])
  assert.equal(deliver(pane).status, 'delivered')
  assert.deepEqual(pane.writes, ['buffer', 'paste', 'C-m'])
})

test('a live padded Claude composer still reads typed text, line breaks and the exact wake text', () => {
  const typed = classifyLive(liveFrame([livePad('❯ please hold this draft')]))
  assert.equal(typed.readable && typed.composer, 'other_content')
  assert.equal(typed.readable && typed.userInput, true)
  const multiLine = classifyLive(liveFrame([livePad('❯ first line'), livePad('  second line')]))
  assert.equal(multiLine.readable && multiLine.composer, 'other_content')
  const exact = classifyLive(liveFrame([livePad(`❯ ${AUTOMATED_WAKE_PROMPT}`)]))
  assert.equal(exact.readable && exact.composer, 'exact_prompt')
  assert.equal(exact.readable && exact.userInput, false)
})

for (const [name, screen] of Object.entries({
  typed: liveFrame([livePad('❯ please hold this draft')]),
  lineBreak: liveFrame([livePad('❯ first line'), livePad('  second line')]),
  busy: liveBusy
})) {
  test(`routine wake refuses a live ${name} Claude frame without modifying it`, () => {
    const pane = paneRunner(screen)
    assert.throws(() => deliver(pane), (error: unknown) => error instanceof TmuxDeliveryFailed)
    assert.deepEqual(pane.writes, [])
    assert.equal(pane.screen, screen)
  })
}

test('a live busy Claude frame reads busy from its interrupt hint', () => {
  const facts = classifyLive(liveBusy)
  assert.equal(facts.readable && facts.busy, true)
})

// Padding fills the row to the pane width, so it cannot be told apart from spaces typed at the end.
test('accepted limit: typed trailing-only spaces read as layout padding', () => {
  const whitespaceDraft = classifyLive(frame(['❯    ']))
  assert.equal(whitespaceDraft.readable && whitespaceDraft.composer, 'empty')
  const promptWithTrailingSpaces = classifyLive(frame([`❯ ${AUTOMATED_WAKE_PROMPT}  `]))
  assert.equal(promptWithTrailingSpaces.readable && promptWithTrailingSpaces.composer, 'exact_prompt')
})

test('an uncertain routine paste defers across scheduler attempts and needs two spaced empty views', async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const pane = paneRunner()
  const paneId = namespacedPaneId(28)
  const provider = providerProcessFixture([{ id: paneId, session: 'tns-claude-composer', family: 'claude', index: 0 }])
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(), schedulerDisabled: true, wakeAckTimeoutMs: 10, wakeInputRecheckDelayMs: 0,
    tmuxDeliverySleeper: () => {}, processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: args => provider.evidence(args) ?? pane.runner(args),
    tmuxRunnerAsync: provider.observationRunner()
  })
  try {
    const ws = 'ws-claude-composer'
    const sessionId = 'fixture-claude-composer'
    const tmuxSessionName = 'tns-claude-composer'
    await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
    const agent = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles: ['dev'], sessionId })
    await service.startRuntimeSessionAsync({
      workspaceId: ws, agentId: agent.id, sessionId, tmuxSessionName, primaryWindowIndex: 0, primaryPaneId: paneId
    })
    const binding = await service.createTerminalBinding({
      workspaceId: ws, agentId: agent.id, sessionId, tmuxSessionName, tmuxWindowIndex: 0, tmuxPaneIndex: 0, tmuxPaneId: paneId
    })
    const task = await service.createTaskAsync({
      listId: `work::workspace-${ws}`, title: 'Fixture assigned work', status: 'ready',
      metadata: { workspaceId: ws, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const send = (prompt = AUTOMATED_WAKE_PROMPT) => service['sendWakeToBindingAsync']({
      workspaceId: ws, agent, binding, target: `${tmuxSessionName}:0.0`, taskId: task.id,
      title: task.title, reason: 'assigned_claim', prompt
    })
    pane.paste = prompt => {
      assert.equal(prompt, AUTOMATED_WAKE_PROMPT)
      return scrolled
    }
    assert.deepEqual(await send(), { ok: false, reason: 'prompt_insertion_unverified' })
    assert.deepEqual(pane.writes, ['buffer', 'paste'])
    assert.equal(pane.screen, scrolled)
    const afterUncertain = await service.getTaskByIdAsync(task.id)
    assert.equal(afterUncertain?.metadata?.wakeSubmission, undefined, 'uncertain input must not gain a recovery receipt')

    t.mock.timers.tick(11)
    const simultaneous = await Promise.all([send(), send(VERBOSE_AUTOMATED_WAKE_PROMPT)])
    assert.ok(simultaneous.every(result => !result.ok))
    assert.deepEqual(pane.writes, ['buffer', 'paste'])

    for (const prompt of [AUTOMATED_WAKE_PROMPT, VERBOSE_AUTOMATED_WAKE_PROMPT, AUTOMATED_WAKE_PROMPT]) {
      t.mock.timers.tick(11)
      assert.equal((await send(prompt)).ok, false)
      assert.deepEqual(pane.writes, ['buffer', 'paste'])
      assert.equal(pane.screen, scrolled)
    }

    pane.screen = idle
    pane.paste = prompt => frame([`❯ ${prompt}`])
    t.mock.timers.tick(11)
    assert.deepEqual(await send(), { ok: false, reason: 'claude_wake_insertion_pending' })
    assert.deepEqual(pane.writes, ['buffer', 'paste'])
    t.mock.timers.tick(11)
    assert.deepEqual(await send(), { ok: true })
    assert.deepEqual(pane.writes, ['buffer', 'paste', 'buffer', 'paste', 'C-m'])
    const stored = await service.getTaskByIdAsync(task.id)
    assert.equal((stored?.metadata?.wakeSubmission as { state?: string } | undefined)?.state, 'verified')
  } finally {
    await db.close()
  }
})

const labeledRule = '──── session A ' + '─'.repeat(47)
const labeled = (rows: string[], above?: string[]) => frame(rows, above).replace(RULE, labeledRule)

test('a session label on the opening rule permits one verified Claude wake', () => {
  const pane = paneRunner(labeled(['❯ ']))
  assert.deepEqual(classifyLive(pane.screen), classifyLive(idle))
  pane.paste = prompt => labeled([`❯ ${prompt}`])
  assert.equal(deliver(pane).status, 'delivered')
  assert.deepEqual(pane.writes, ['buffer', 'paste', 'C-m'])
})

test('the labeled rule does not obscure a spinner or queued wake', () => {
  const busy = classifyLive(labeled(['❯ '], ['✻ Working…']))
  assert.equal(busy.readable && busy.busy, true)
  const queued = classifyLive(labeled(['❯ '], [`❯ ${AUTOMATED_WAKE_PROMPT}`]))
  assert.equal(queued.readable && queued.composer, 'queued')
})

for (const [name, screen] of Object.entries({
  draft: labeled(['❯ keep this']),
  multiline: labeled(['❯ ', '  keep this']),
  partial: labeled(['❯ codorq-wake: check']),
  scrollback: labeled(['❯ ', 'transcript continues']),
  detached: labeled(['output', '❯ ']),
  missingClose: labeled(['❯ ']).replace(RULE, ''),
  labeledClose: labeled(['❯ ']).replace(RULE, labeledRule),
  malformedFooter: labeled(['❯ ']) + 'unrecognized status',
  dialog: labeled(['❯ 1. Yes', '  2. No'])
})) {
  test(`labeled Claude composer refuses ${name} before any write`, () => {
    const pane = paneRunner(screen)
    assert.throws(() => deliver(pane), TmuxDeliveryFailed)
    assert.deepEqual(pane.writes, [])
  })
}
