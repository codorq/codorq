// Task 5dc87107. The operator watched ag-codorq-gamma (codorq:1.4) receive codorq-wake text in its
// composer while a browser QA matrix (`node …/evidence/…`, started 20:53:48 local) was running. The
// runtime record shows the shape: busy refusals at 18:44, 18:49 and 18:54Z while the turn ran, then
// at 19:00:37Z the wake passed the busy gate, was pasted, and was recorded as `skipped` with
// prompt_insertion_unverified -- no Enter, but the text stayed in the composer. By then the agent's
// turn had ended ("I am waiting for the browser matrix run to complete."), so there was no spinner
// above the composer and no "esc to cancel" footer; the only live evidence was the command row
// Antigravity draws BELOW its composer. The frame below is that delivery diagnostic's capture,
// verbatim; the pre-paste frame differs only in the empty composer.
process.env.NODE_ENV = 'test'
import test from 'node:test'
import { WAKE_ACK_WINDOW_MS } from '../src/core/wake-submission.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MemoryService } from '../src/core/service.js'
import {
  classifyPaneForRedrive,
  hasVisibleAgentWorkInPane,
  inspectPaneInput,
  sendTextToTargetWithEnterVerification,
  TmuxDeliveryFailed,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'operator')

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

const WAKE = 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'
const RULE = '─'.repeat(63)
const HISTORY = [
  '  evaluation for task 2c227fdc-d754-4c62-805c-d2ed725a9310',
  '  measuring font scaling and horizontal overflow across the',
  '  route matrix at 150% root font size (viewports 1024 and',
  '  1440 in light and dark themes). I am waiting for the',
  '  browser matrix run to complete.',
  ''
]
const RUNNING_ROWS = [
  RULE,
  `  ● [20:53:48] node ${macHome}/.codorq/evi... running`
]
const FOOTER_RUNNING = '  accept-edits · Gemini 3.8 Flash · medium · 1 task(s) · /tasks'
const FOOTER_IDLE = '  accept-edits · Gemini 3.8 Flash · medium'

const frame = (composer: string[], { running = true }: { running?: boolean } = {}) => [
  ...HISTORY,
  RULE,
  ...composer,
  ...(running ? RUNNING_ROWS : []),
  RULE,
  running ? FOOTER_RUNNING : FOOTER_IDLE,
  ''
].join('\n')

const EMPTY_COMPOSER = ['> ']
const WAKE_COMPOSER = [
  '> codorq-wake: automated runtime check-in (not',
  '  operator-typed) — run workspace_my_work, then resume',
  '  assigned work'
]

// The 19:00:37Z delivery diagnostic, unchanged.
const VERBATIM_AFTER_PASTE = frame(WAKE_COMPOSER)
const RUNNING_BEFORE_PASTE = frame(EMPTY_COMPOSER)
const IDLE_BEFORE_PASTE = frame(EMPTY_COMPOSER, { running: false })
const IDLE_AFTER_PASTE = frame(WAKE_COMPOSER, { running: false })

function staticRunner(screen: string): TmuxRunner {
  return (args) => args[0] === 'capture-pane'
    ? { status: 0, stdout: screen, stderr: '' }
    : { status: 0, stdout: '', stderr: '' }
}

const lines = (screen: string) => ({ lines: screen.split('\n'), styledLines: null })

test('the sanitized incident frame matches the recorded diagnostic', () => {
  assert.equal(VERBATIM_AFTER_PASTE, [
    '  evaluation for task 2c227fdc-d754-4c62-805c-d2ed725a9310',
    '  measuring font scaling and horizontal overflow across the',
    '  route matrix at 150% root font size (viewports 1024 and',
    '  1440 in light and dark themes). I am waiting for the',
    '  browser matrix run to complete.',
    '',
    RULE,
    '> codorq-wake: automated runtime check-in (not',
    '  operator-typed) — run workspace_my_work, then resume',
    '  assigned work',
    RULE,
    `  ● [20:53:48] node ${macHome}/.codorq/evi... running`,
    RULE,
    '  accept-edits · Gemini 3.8 Flash · medium · 1 task(s) · /tasks',
    ''
  ].join('\n'))
})

test('a command running below the Antigravity composer is visible work though the turn has ended', () => {
  assert.equal(hasVisibleAgentWorkInPane('%28', staticRunner(RUNNING_BEFORE_PASTE)), true)
  assert.equal(hasVisibleAgentWorkInPane('%28', staticRunner(VERBATIM_AFTER_PASTE)), true)
})

test('a second command row and a "more" marker keep the pane busy', () => {
  const screen = RUNNING_BEFORE_PASTE.replace(
    RUNNING_ROWS[1],
    `${RUNNING_ROWS[1]}\n  ● [20:54:02] npm run test:focused... running\n  ↓ 1 more`
  )
  assert.equal(hasVisibleAgentWorkInPane('%28', staticRunner(screen)), true)
})

test('the same pane with the command finished is idle', () => {
  assert.equal(hasVisibleAgentWorkInPane('%28', staticRunner(IDLE_BEFORE_PASTE)), false)
})

test('a command row left in scrollback above the composer does not keep a settled pane busy', () => {
  const screen = [
    `  ● [20:53:48] node ${macHome}/.codorq/evi... running`,
    '  The browser matrix finished: 0 overflows.',
    '',
    RULE,
    '> ',
    RULE,
    FOOTER_IDLE,
    ''
  ].join('\n')
  assert.equal(hasVisibleAgentWorkInPane('%28', staticRunner(screen)), false)
})

test('the redrive classifier reads the running command as busy, so no Enter is sent for a stranded wake', () => {
  const facts = classifyPaneForRedrive(lines(VERBATIM_AFTER_PASTE), WAKE)
  assert.ok(facts.readable)
  assert.equal(facts.busy, true)
  assert.equal(facts.composer, 'exact_prompt')
  const idle = classifyPaneForRedrive(lines(IDLE_AFTER_PASTE), WAKE)
  assert.ok(idle.readable)
  assert.equal(idle.busy, false)
})

test('an operator draft in the composer of a running pane is still protected', () => {
  const screen = frame(['> please also check the 1440 dark run'])
  const composerRow = screen.split('\n').findIndex((line) => line.startsWith('> please'))
  const withCursor: TmuxRunner = (args) => args[0] === 'display-message'
    ? { status: 0, stdout: String(composerRow), stderr: '' }
    : staticRunner(screen)(args)
  assert.equal(hasVisibleAgentWorkInPane('%28', withCursor), true)
  assert.equal(inspectPaneInput('%28', withCursor).status, 'user_input')
})

// A pane that turns busy between the gate and the submit: the paste lands, then the next read shows
// the command row. The orchestrator must not press Enter into it.
function racingPane() {
  const calls: string[][] = []
  let pasted = false
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'paste-buffer') pasted = true
    if (args[0] === 'capture-pane') return { status: 0, stdout: pasted ? VERBATIM_AFTER_PASTE : IDLE_BEFORE_PASTE, stderr: '' }
    if (args[0] === 'display-message') return { status: 0, stdout: '0\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { calls, runner }
}

const submitKeys = (calls: string[][]) => calls.filter((call) => call[0] === 'send-keys' && (call.includes('Enter') || call.includes('C-m')))

test('a wake refuses to submit when the pane turned busy while it was pasted', () => {
  const { calls, runner } = racingPane()
  assert.throws(
    () => sendTextToTargetWithEnterVerification('%28', WAKE, runner, { family: 'antigravity', settleMs: 0, refuseSubmitWhileBusy: true }),
    (error: unknown) => error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'target_busy_before_submit'
  )
  assert.deepEqual(submitKeys(calls), [], 'no Enter, C-m or retry reaches the running pane')
  assert.equal(calls.filter((call) => call[0] === 'send-keys' && call.some((arg) => /^(C-u|C-c|Escape|BSpace)$/.test(arg))).length, 0, 'and the composer is not cleared')
})

test('without the guard the same race submits, which is what the guard prevents', () => {
  const { calls, runner } = racingPane()
  try {
    sendTextToTargetWithEnterVerification('%28', WAKE, runner, { family: 'antigravity', settleMs: 0 })
  } catch {
    // Verification fails on the static frame; only whether a submit key was sent matters here.
  }
  assert.ok(submitKeys(calls).length > 0)
})

function fakePane(state: { running: boolean }, captures?: { running: string; idle: string }) {
  const calls: string[][] = []
  const pane = { pasted: false, submitted: false, turnStartsOnPaste: false }
  const buffers = new Map<string, string>()
  let pastedText = ''
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'agy\n', stderr: '' }
    if (args[0] === 'set-buffer') buffers.set(args[2], args.at(-1) || '')
    if (args[0] === 'paste-buffer') {
      pastedText = buffers.get(args[args.indexOf('-b') + 1]) || ''
      pane.pasted = true
      if (pane.turnStartsOnPaste) state.running = true
    }
    if (args[0] === 'send-keys' && (args.includes('Enter') || args.includes('C-m')) && pane.pasted) pane.submitted = true
    if (args[0] === 'capture-pane') {
      const screen = pane.submitted
        ? frame(['> '], { running: false }).replace('  browser matrix run to complete.', `> ${pastedText}\n⣷  Working...`)
        : pane.pasted
          ? frame([`> ${pastedText}`], { running: state.running })
          : captures?.[state.running ? 'running' : 'idle'] ?? frame(EMPTY_COMPOSER, { running: state.running })
      return { status: 0, stdout: screen, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { calls, pane, runner }
}

const writes = (calls: string[][]) => calls.filter((call) => call[0] === 'paste-buffer' || call[0] === 'send-keys')
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function setup(runner: TmuxRunner) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: '%910391', session: 'tns-agy-running', window: 1, index: 4, family: 'antigravity' }])
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    hostMachineIdReader: () => 'fixture-host-588f69f4',
    wakeInputRecheckDelayMs: 0,
    tmuxDeliverySleeper: () => {},
    // A fixture that returns to a shell must retire the provider from both views.
    processLister: pid => runner(['display-message', '-p', '-t', 'tns-agy-running:1.4', '#{pane_current_command}']).stdout.trim() === 'zsh'
      ? [] : provider.processLister(pid),
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: args => provider.merge(args, runner(args))
  })
  const wsId = 'ws-agy-running-command'
  service.upsertWorkspace({ id: wsId, title: 'Antigravity running command', paths: ['/tmp/ws-agy-running-command'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev'], sessionId: 'sess-agy-run' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-agy-run' })
  // Assigned executable work, with no task_activity_ping anywhere: the pane alone shows the command.
  service.createTask({
    listId: `work::workspace-${wsId}`,
    title: 'Antigravity assigned task',
    status: 'ready',
    actorAgent: 'human',
    metadata: { workspaceId: wsId, assignedAgentId: agent.id, requiredRoles: ['dev'],
      executionReady: true, acceptanceCriteria: ['Wake only at an idle prompt'], testPlan: ['Check running and idle captures'] }
  })
  await tick()
  const binding = await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'sess-agy-run',
    tmuxSessionName: 'tns-agy-running',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 4
  })
  return { db, service, wsId, agent, binding, target: 'tns-agy-running:1.4' }
}

// Task64cbeaad: these are genuine PRE-injection and completed captures from an owned native
// Antigravity1.3.3 client, not a busy footer copied from the post-injection September incident.
// Only the header account email was redacted. Provenance records raw/fixture hashes and the
// live background PID at capture; the classifier was also run read-only against the real pane.
const nativeCapture = (name: string) => readFileSync(new URL(`./fixtures/antigravity-background-64cb/${name}.txt`, import.meta.url), 'utf8')
const NATIVE_RUNNING = nativeCapture('active')
const NATIVE_COMPLETED = nativeCapture('completed')

test('native background npm test stays busy at an idle prompt and releases when the same command completes', () => {
  assert.doesNotMatch(NATIVE_RUNNING, /esc to cancel|codorq-wake:/)
  assert.match(NATIVE_RUNNING, /\? for shortcuts.*1 task\(s\).*\/tasks/)
  assert.match(NATIVE_RUNNING, /● \[16:23:22\] npm test running/)
  assert.equal(inspectPaneInput('%owned', staticRunner(NATIVE_RUNNING)).status, 'empty')
  assert.equal(hasVisibleAgentWorkInPane('%owned', staticRunner(NATIVE_RUNNING)), true)
  assert.match(NATIVE_COMPLETED, /BACKGROUND_COMPLETE/)
  assert.doesNotMatch(NATIVE_COMPLETED, /npm test running|esc to cancel/)
  assert.equal(inspectPaneInput('%owned', staticRunner(NATIVE_COMPLETED)).status, 'empty')
  assert.equal(hasVisibleAgentWorkInPane('%owned', staticRunner(NATIVE_COMPLETED)), false)
})

test('assigned, idle, directed-channel and role-ready wakes share suppression for the native background capture', async () => {
  for (const reason of ['assigned', 'idle_tick', 'channel_attention_direct', 'role_ready']) {
    const state = { running: true }
    // Native captures drive eligibility. Existing simulated composer responses below are used
    // only to verify delivery after the completed control; no wake was sent to the live client.
    const { calls, pane, runner } = fakePane(state, { running: NATIVE_RUNNING, idle: NATIVE_COMPLETED })
    const { db, service, wsId, agent, binding, target } = await setup(runner)
    const wake = () => (service as any).sendWakeToBindingAsync({
      workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Native background fixture', reason,
      ...(reason === 'channel_attention_direct' ? { requireExecutableWork: false } : {})
    })
    try {
      calls.length = 0
      assert.deepEqual(await wake(), { ok: false, reason: 'target_busy_agent_work_visible' }, reason)
      assert.deepEqual(writes(calls), [], `${reason}: zero paste, submit or clearing keys while the command runs`)
      state.running = false
      assert.deepEqual(await wake(), { ok: true }, `${reason}: completion releases the same pane`)
      assert.equal(calls.filter(call => call[0] === 'paste-buffer').length, 1, reason)
      assert.ok(pane.submitted, reason)
    } finally {
      await db.close()
    }
  }
})

test('a generic wake makes zero pane writes while the command runs, with no task heartbeat, and is delivered once at idle', async () => {
  const state = { running: true }
  const { calls, pane, runner } = fakePane(state)
  const { db, service, wsId, agent, binding, target } = await setup(runner)
  try {
    const wake = () => (service as any).sendWakeToBindingAsync({
      workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick'
    })
    calls.length = 0
    for (let attempt = 0; attempt < 3; attempt++) {
      assert.deepEqual(await wake(), { ok: false, reason: 'target_busy_agent_work_visible' })
    }
    assert.deepEqual(writes(calls), [], 'no paste, Enter or clearing key reaches the pane while node runs')

    state.running = false
    assert.deepEqual(await wake(), { ok: true })
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1, 'exactly one copy is pasted at idle')
    assert.ok(pane.submitted)
  } finally {
    await db.close()
  }
})

test('a command that starts during the paste leaves the wake unsubmitted and records it as inserted', async () => {
  const state = { running: false }
  const { calls, pane, runner } = fakePane(state)
  pane.turnStartsOnPaste = true
  const { db, service, wsId, agent, binding, target } = await setup(runner)
  try {
    calls.length = 0
    const result = await (service as any).sendWakeToBindingAsync({
      workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick'
    })
    assert.deepEqual(result, { ok: false, reason: 'target_busy_before_submit' })
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1)
    assert.deepEqual(submitKeys(calls), [], 'no Enter is pressed into the command that just started')
    assert.equal(pane.submitted, false)

    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    const row = rows.find((candidate: any) => candidate.metadata?.reason === 'target_busy_before_submit')
    assert.ok(row, 'the refusal is recorded with its own reason')
    assert.equal((row as any).metadata.terminalSubmission, 'inserted_unsubmitted', 'the record says the text is in the composer, not that nothing was written')

    calls.length = 0
    const again = await (service as any).sendWakeToBindingAsync({
      workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick'
    })
    assert.equal(again.ok, false)
    assert.deepEqual(writes(calls), [], 'the next tick neither pastes a second copy nor submits the first')
  } finally {
    await db.close()
  }
})

test('the explicit busy-pane override still reaches a running pane', async () => {
  const state = { running: true }
  const { calls, runner } = fakePane(state)
  const { db, service, wsId, agent, binding, target } = await setup(runner)
  try {
    calls.length = 0
    await (service as any).sendWakeToBindingAsync({
      workspaceId: wsId, agent, binding, target,
      taskId: `context-clear:${agent.id}`, title: 'Hard context directive', reason: 'context_clear',
      overrideUnackableWake: true, allowBusyPaneDelivery: true
    })
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1)
  } finally {
    await db.close()
  }
})

test('review boundary: generic wake resumes once after paste-race command finishes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const state = { running: false }
  const { calls, pane, runner } = fakePane(state)
  pane.turnStartsOnPaste = true
  const { db, service, wsId, agent, binding, target } = await setup(runner)
  try {
    const wake = () => (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick' })
    assert.deepEqual(await wake(), { ok: false, reason: 'target_busy_before_submit' })
    t.mock.timers.tick(WAKE_ACK_WINDOW_MS + 1)
    await service.touchLivenessAsync('sess-agy-run')
    state.running = false
    pane.turnStartsOnPaste = false
    calls.length = 0
    const result = await wake()
    assert.equal(result.ok, true)
    assert.ok(pane.submitted)
    assert.equal(calls.filter(call => call[0] === 'paste-buffer').length, 0, 'recovery must never paste twice')
    assert.equal(submitKeys(calls).length, 1, 'one verified Enter-only recovery')
  } finally { await db.close() }
})

// Task db46e713: a wake addressed to the bound pane's stable id recovers only while that id is
// proven to be the binding's coordinates on its own tmux server; otherwise it writes nothing.
test('generic inserted recovery submits a pane-id wake once only while the id is proven to be the bound pane', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const state = { running: false }
  const { calls, pane, runner } = fakePane(state)
  pane.turnStartsOnPaste = true
  const server = { socketPath: '/private/tmp/tmux-501/default', startedAtSec: Math.floor(Date.now() / 1000) - 60 }
  const paneIdRunner: TmuxRunner = args => {
    if (args[0] === 'display-message' && args.includes('#{socket_path}')) return { status: 0, stdout: `${server.socketPath}\n`, stderr: '' }
    if (args[0] === 'list-sessions' && args.includes('#{start_time}')) return { status: 0, stdout: `${server.startedAtSec}\n`, stderr: '' }
    return runner(args)
  }
  const { db, service, wsId, agent } = await setup(paneIdRunner)
  try {
    db.raw().prepare('UPDATE terminal_bindings SET tmux_pane_id = ?, tmux_socket_path = ? WHERE agent_id = ?').run('%910391', server.socketPath, agent.id)
    const binding = await service.getTerminalBinding(agent.id, wsId)
    const wake = () => (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target: '%910391', taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick' })
    assert.deepEqual(await wake(), { ok: false, reason: 'target_busy_before_submit' })
    t.mock.timers.tick(WAKE_ACK_WINDOW_MS + 1)
    await service.touchLivenessAsync('sess-agy-run')
    state.running = false
    pane.turnStartsOnPaste = false
    server.socketPath = '/private/tmp/tmux-501/other'
    calls.length = 0
    assert.equal((await wake()).reason, 'inserted_generic_wake_recovery_deferred', 'an id on another tmux server is not the bound pane')
    assert.deepEqual(writes(calls), [])
    server.socketPath = '/private/tmp/tmux-501/default'
    const result = await wake()
    assert.equal(result.ok, true)
    assert.ok(pane.submitted)
    assert.equal(calls.filter(call => call[0] === 'paste-buffer').length, 0, 'recovery must never paste twice')
    assert.equal(submitKeys(calls).length, 1, 'one verified Enter-only recovery')
  } finally { await db.close() }
})

test('review boundary: mixed operator draft after paste is never submitted', () => {
  const calls: string[][] = []
  let pasted = false
  const mixed = frame([`> ${WAKE}`, '  operator: do not send this draft'], { running: false })
  const runner: TmuxRunner = args => {
    calls.push([...args])
    if (args[0] === 'paste-buffer') pasted = true
    return args[0] === 'capture-pane' ? { status: 0, stdout: pasted ? mixed : IDLE_BEFORE_PASTE, stderr: '' } : { status: 0, stdout: '0', stderr: '' }
  }
  assert.throws(() => sendTextToTargetWithEnterVerification('%owned', WAKE, runner, { family: 'antigravity', settleMs: 0, refuseSubmitWhileBusy: true }))
  assert.deepEqual(submitKeys(calls), [])
})

test('review boundary: command begins during final input capture, no paste reaches busy pane', async () => {
  const state = { running: false }
  const original = fakePane(state)
  let styled = 0
  const runner: TmuxRunner = args => {
    if (args[0] === 'capture-pane' && args.includes('-e') && !original.pane.pasted) {
      styled++
      if (styled === 2) state.running = true
    }
    return original.runner(args)
  }
  const { db, service, wsId, agent, binding, target } = await setup(runner)
  try {
    original.calls.length = 0
    await (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick' })
    assert.equal(styled, 2)
    assert.deepEqual(writes(original.calls), [])
  } finally { await db.close() }
})

test('guarded Antigravity refuses an existing operator draft and a clipped automated prompt with zero writes', () => {
  for (const [screen, submitOnly] of [[frame(['> operator draft', '  keep this continuation'], { running: false }), false], [frame(['> codorq-wake: automated runtime check-in'], { running: false }), true]] as const) {
    const calls: string[][] = []
    const runner: TmuxRunner = args => { calls.push([...args]); return args[0] === 'capture-pane' ? { status: 0, stdout: screen, stderr: '' } : { status: 0, stdout: '0', stderr: '' } }
    assert.throws(() => sendTextToTargetWithEnterVerification('%owned', WAKE, runner, { family: 'antigravity', settleMs: 0, refuseSubmitWhileBusy: true, submitOnly }))
    assert.deepEqual(writes(calls), [])
  }
})

test('guarded Antigravity stops retry keys when operator text appears after the first submit', () => {
  const calls: string[][] = []; let pasted = false; let firstEnter = false
  const runner: TmuxRunner = args => {
    calls.push([...args]); if (args[0] === 'paste-buffer') pasted = true
    if (args[0] === 'send-keys' && args.includes('Enter')) firstEnter = true
    const screen = !pasted ? IDLE_BEFORE_PASTE : firstEnter ? frame([...WAKE_COMPOSER, '  operator continuation'], { running: false }) : IDLE_AFTER_PASTE
    return args[0] === 'capture-pane' ? { status: 0, stdout: screen, stderr: '' } : { status: 0, stdout: '0', stderr: '' }
  }
  assert.throws(() => sendTextToTargetWithEnterVerification('%owned', WAKE, runner, { family: 'antigravity', settleMs: 0, refuseSubmitWhileBusy: true }))
  assert.equal(submitKeys(calls).length, 1)
  assert.ok(!calls.some(args => args[0] === 'send-keys' && (args.includes('C-u') || args.includes('C-c'))))
})

test('generic inserted recovery keeps operator edits untouched and escalates persistent refusal', async () => {
  const state = { running: false }; const original = fakePane(state); original.pane.turnStartsOnPaste = true; let mixed = false
  const runner: TmuxRunner = args => {
    const result = original.runner(args)
    return args[0] === 'capture-pane' && mixed ? { status: 0, stdout: frame([...WAKE_COMPOSER, '  operator continuation'], { running: false }), stderr: '' } : result
  }
  const { db, service, wsId, agent, binding, target } = await setup(runner)
  try {
    const wake = () => (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick' })
    assert.equal((await wake()).reason, 'target_busy_before_submit')
    mixed = true; state.running = false; original.calls.length = 0
    assert.equal((await wake()).reason, 'inserted_generic_wake_recovery_deferred')
    assert.deepEqual(writes(original.calls), [])
    assert.ok(service.listChannelHistory(`workspace/${wsId}/lead`, 20).some(row => row.metadata?.reason === 'operator_draft_present'))
  } finally { await db.close() }
})

test('generic inserted recovery refuses a replaced runtime identity with zero writes', async () => {
  const state = { running: false }; const original = fakePane(state); original.pane.turnStartsOnPaste = true
  const { db, service, wsId, agent, binding, target } = await setup(original.runner)
  try {
    const wake = () => (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick' })
    assert.equal((await wake()).reason, 'target_busy_before_submit')
    // Hydrate the durable inserted attempt while the original identity is still current.
    assert.equal((await wake()).reason, 'target_busy_before_submit')
    // Rotate only through the same operator-approved path exercised by session continuity tests.
    const approval = await service.createApprovalRequestAsync({
      workspaceId: wsId, sessionId: agent.sessionId!, agentId: agent.id,
      requestType: 'identity_takeover', description: 'isolated recovery boundary fixture',
      metadata: { takeover: { workspaceId: wsId, agentId: agent.id, incumbentSessionId: agent.sessionId!, targetSessionId: 'replacement-session' } }
    })
    await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator' }, { route: 'operator_ui' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'replacement-session',
      metadata: { operatorApprovedRotation: true, takeoverApprovalId: approval.id } }, { route: 'operator_ui' })
    state.running = false; original.calls.length = 0
    assert.equal((await wake()).reason, 'inserted_generic_wake_recovery_deferred')
    assert.deepEqual(writes(original.calls), [])
    assert.ok(service.listChannelHistory(`workspace/${wsId}/lead`, 20).some(row => row.metadata?.reason === 'identity_changed'))
  } finally { await db.close() }
})


test('generic inserted recovery rechecks cancelled work before Enter and recovers once when work returns', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const state = { running: false }; const original = fakePane(state); original.pane.turnStartsOnPaste = true
  const { db, service, wsId, agent, binding, target } = await setup(original.runner)
  try {
    const wake = () => (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick' })
    assert.equal((await wake()).reason, 'target_busy_before_submit')
    t.mock.timers.tick(WAKE_ACK_WINDOW_MS + 1)
    await service.touchLivenessAsync('sess-agy-run')
    db.raw().prepare("UPDATE tasks SET status='cancelled'").run()
    state.running = false; original.pane.turnStartsOnPaste = false; original.calls.length = 0
    assert.equal((await wake()).reason, 'no_executable_worker_work')
    assert.deepEqual(writes(original.calls), [], 'cancelled last work must not authorize recovery Enter')
    assert.ok(service.listChannelHistory(`workspace/${wsId}/lead`, 20).some(row => row.metadata?.reason === 'no_executable_worker_work'))
    db.raw().prepare("UPDATE tasks SET status='ready'").run()
    assert.equal((await wake()).ok, true)
    assert.equal(original.calls.filter(call => call[0] === 'paste-buffer').length, 0)
    assert.equal(submitKeys(original.calls).length, 1)
    original.calls.length = 0
    await wake()
    assert.deepEqual(writes(original.calls), [], 'verified recovery cannot repeat Enter')
  } finally { await db.close() }
})

test('generic inserted recovery fails closed when current executable queue cannot be read', async () => {
  const state = { running: false }; const original = fakePane(state); original.pane.turnStartsOnPaste = true
  const { db, service, wsId, agent, binding, target } = await setup(original.runner)
  try {
    const wake = () => (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick' })
    assert.equal((await wake()).reason, 'target_busy_before_submit')
    state.running = false; original.calls.length = 0
    ;(service as any).workerWakeHasExecutableWorkAsync = async () => { throw new Error('owned queue unavailable') }
    assert.equal((await wake()).reason, 'no_executable_worker_work')
    assert.deepEqual(writes(original.calls), [])
  } finally { await db.close() }
})

test('generic inserted recovery refuses session rotation during asynchronous eligibility reads', async () => {
  const state = { running: false }; const original = fakePane(state); original.pane.turnStartsOnPaste = true
  const { db, service, wsId, agent, binding, target } = await setup(original.runner)
  try {
    const wake = () => (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick' })
    assert.equal((await wake()).reason, 'target_busy_before_submit')
    state.running = false; original.calls.length = 0
    const readQueue = (service as any).workerWakeHasExecutableWorkAsync.bind(service)
    ;(service as any).workerWakeHasExecutableWorkAsync = async (input: unknown) => {
      const eligible = await readQueue(input)
      const approval = await service.createApprovalRequestAsync({
        workspaceId: wsId, sessionId: agent.sessionId!, agentId: agent.id,
        requestType: 'identity_takeover', description: 'isolated eligibility-read rotation fixture',
        metadata: { takeover: { workspaceId: wsId, agentId: agent.id, incumbentSessionId: agent.sessionId!, targetSessionId: 'queue-rotation-session' } }
      })
      await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator' }, { route: 'operator_ui' })
      await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'queue-rotation-session',
        metadata: { operatorApprovedRotation: true, takeoverApprovalId: approval.id } }, { route: 'operator_ui' })
      return eligible
    }
    assert.equal((await wake()).ok, false)
    assert.deepEqual(writes(original.calls), [], 'rotated identity during eligibility cannot authorize recovery Enter')
    assert.ok(service.listChannelHistory(`workspace/${wsId}/lead`, 20).some(row => row.metadata?.reason === 'identity_changed'))
  } finally { await db.close() }
})

test('generic inserted recovery rechecks the agent process after asynchronous queue reads', async () => {
  const state = { running: false }; const original = fakePane(state); original.pane.turnStartsOnPaste = true; let shell = false
  const runner: TmuxRunner = args => shell && args[0] === 'display-message' && args.includes('#{pane_current_command}')
    ? { status: 0, stdout: 'zsh\n', stderr: '' } : original.runner(args)
  const { db, service, wsId, agent, binding, target } = await setup(runner)
  try {
    const wake = () => (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick' })
    assert.equal((await wake()).reason, 'target_busy_before_submit')
    state.running = false; original.calls.length = 0
    const readQueue = (service as any).workerWakeHasExecutableWorkAsync.bind(service)
    ;(service as any).workerWakeHasExecutableWorkAsync = async (input: unknown) => {
      const eligible = await readQueue(input)
      shell = true
      return eligible
    }
    assert.equal((await wake()).ok, false)
    assert.deepEqual(writes(original.calls), [], 'returning to shell during queue lookup cannot authorize Enter')
  } finally { await db.close() }
})

test('generic inserted recovery refuses a pane that returned to a shell with zero writes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const state = { running: false }; const original = fakePane(state); original.pane.turnStartsOnPaste = true; let shell = false
  const runner: TmuxRunner = args => shell && args[0] === 'display-message' && args.includes('#{pane_current_command}')
    ? { status: 0, stdout: 'zsh\n', stderr: '' } : original.runner(args)
  const { db, service, wsId, agent, binding, target } = await setup(runner)
  try {
    const wake = () => (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick' })
    assert.equal((await wake()).reason, 'target_busy_before_submit')
    t.mock.timers.tick(WAKE_ACK_WINDOW_MS + 1)
    await service.touchLivenessAsync('sess-agy-run')
    shell = true; state.running = false; original.calls.length = 0
    assert.equal((await wake()).reason, 'inserted_generic_wake_recovery_deferred')
    assert.deepEqual(writes(original.calls), [])
  } finally { await db.close() }
})

// Real inserted-recovery branch with synthetic process/tmux evidence. No native terminal.
test('forced supervision recovery diagnostics preserve operator edits and one verified submit without logging composer text', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const state = { running: false }
  const original = fakePane(state)
  original.pane.turnStartsOnPaste = true
  let mixed = false
  const runner: TmuxRunner = args => {
    const result = original.runner(args)
    return args[0] === 'capture-pane' && mixed
      ? { status: 0, stdout: frame([...WAKE_COMPOSER, '  operator private continuation'], { running: false }), stderr: '' }
      : result
  }
  const { db, service, wsId, agent, binding, target } = await setup(runner)
  const diagnostics: Array<{ event: string; data: Record<string, unknown> }> = []
  const diagnosticService = service as any
  diagnosticService.logSchedulerDiagnostic = (_level: string, event: string, data: Record<string, unknown>) => diagnostics.push({ event, data })
  try {
    const wake = () => (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent, binding, target,
      taskId: `scheduler-${agent.id}`, title: 'Forced synthetic supervision', reason: 'idle_tick', routineLeadSupervisionPeriodAt: 1 })
    assert.equal((await wake()).reason, 'target_busy_before_submit')
    t.mock.timers.tick(WAKE_ACK_WINDOW_MS + 1)
    // Preserve current synthetic session liveness after the mock clock passes the ACK window.
    await service.touchLivenessAsync('sess-agy-run')
    mixed = true; state.running = false; original.calls.length = 0
    assert.equal((await wake()).reason, 'inserted_generic_wake_recovery_deferred')
    assert.deepEqual(writes(original.calls), [])
    const refusal = diagnostics.find(x => x.event === 'lead-supervision-inserted-recovery')
    assert.equal(refusal?.data.userInput, true)
    assert.equal(refusal?.data.identityUnchanged, true)
    assert.equal(JSON.stringify(diagnostics).includes('operator private continuation'), false)
    assert.equal(JSON.stringify(diagnostics).includes(WAKE), false)
    mixed = false; original.pane.turnStartsOnPaste = false; original.calls.length = 0
    assert.equal((await wake()).ok, true)
    assert.equal(original.calls.filter(x => x[0] === 'paste-buffer').length, 0)
    assert.equal(submitKeys(original.calls).length, 1)
    assert.deepEqual(diagnostics.filter(x => x.event === 'lead-supervision-inserted-submit').map(x => x.data.phase), ['attempted', 'verified'])
    original.calls.length = 0
    assert.equal((await wake()).ok, false)
    assert.deepEqual(writes(original.calls), [])
  } finally { await db.close() }
})
