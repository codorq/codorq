import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { detectOpenCodeTuiPaneState, inspectOpenCodeTuiPane } from '../src/terminal/tmux-orchestrator.js'
import { classifyAgentWakeSuppression, isHeadlessOpenCodeAgent } from '../src/core/scheduler-wake.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { createOpenCodeNativePane } from './support/opencode-native-pane.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

const fixture = (name: string) => readFileSync(new URL(`./fixtures/opencode-tui/${name}.txt`, import.meta.url), 'utf8').split('\n')

test('OpenCode TUI screen state is read from its own footer and input box', () => {
  assert.deepEqual(detectOpenCodeTuiPaneState(fixture('idle')), { state: 'idle' })
  assert.deepEqual(detectOpenCodeTuiPaneState(fixture('busy')), { state: 'busy' })
  assert.deepEqual(detectOpenCodeTuiPaneState(fixture('dialog')), { state: 'pending_decision' })
  assert.deepEqual(detectOpenCodeTuiPaneState(['$ ', '']), { state: 'unknown' })

  const typed = fixture('idle').map((line) => line.replace('Ask anything... "What is the tech stack of this project?"', 'fix the failing test'))
  assert.deepEqual(detectOpenCodeTuiPaneState(typed), { state: 'user_input', inputPreview: 'fix the failing test' })
  const pendingWake = fixture('idle').map((line) => line.replace('Ask anything... "What is the tech stack of this project?"', 'codorq-wake: automated runtime check-in'))
  assert.deepEqual(detectOpenCodeTuiPaneState(pendingWake), { state: 'pending_wake' })
})

test('a typed line shaped like the model indicator is preserved as user input, never trimmed into idle', () => {
  const middleDot = fixture('idle').map((line) => line.replace('Ask anything... "What is the tech stack of this project?"', 'docs · update the cheatsheet'))
  assert.deepEqual(detectOpenCodeTuiPaneState(middleDot), { state: 'user_input', inputPreview: 'docs · update the cheatsheet' })

  // Degenerate layout: the typed line sits directly above the bottom border with no separator
  // and no model indicator. It must not be mistaken for the indicator.
  const compact = [
    '┃  codorq · restart',
    '╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
    'tab agents  ctrl+p commands'
  ]
  assert.deepEqual(detectOpenCodeTuiPaneState(compact), { state: 'user_input', inputPreview: 'codorq · restart' })
  const typedBeforeIndicator = [
    '┃  codorq · restart',
    '┃  Build · GLM-5.3 OpenCode Go',
    '╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
    'tab agents  ctrl+p commands'
  ]
  assert.equal(detectOpenCodeTuiPaneState(typedBeforeIndicator).state, 'user_input')
})

test('inspectOpenCodeTuiPane fails closed to unknown when the pane cannot be captured', () => {
  assert.deepEqual(inspectOpenCodeTuiPane('x:1.1', () => ({ status: 1, stdout: '', stderr: 'no pane' })), { state: 'unknown' })
  assert.deepEqual(inspectOpenCodeTuiPane('x:1.1', () => ({ status: 0, stdout: fixture('busy').join('\n'), stderr: '' })), { state: 'busy' })
})

test('a bound native OpenCode TUI is terminal-backed; only a headless one is attention-only', () => {
  const native = { family: 'opencode', metadata: {} } as any
  assert.equal(isHeadlessOpenCodeAgent(native, false), true)
  assert.equal(isHeadlessOpenCodeAgent(native, true), false)
  assert.equal(isHeadlessOpenCodeAgent({ family: 'opencode', metadata: { openCodeTerminalMode: 'linear' } } as any, false), false)
  assert.equal(classifyAgentWakeSuppression(native)?.reason, 'opencode_native_tui_attention_only')
  assert.equal(classifyAgentWakeSuppression(native, { hasLiveBinding: true }), null)
})

// Service-level coverage of the branch in sendWakeToBindingAsync that decides whether text is typed
// into a bound OpenCode pane. The runner serves one fixture capture for every capture-pane call and
// records every tmux call, so each case asserts both the recorded refusal and the absence (or
// presence) of a paste.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

async function newService(screen: string | null | (() => string | null), paneCommand: string | (() => string) = 'opencode') {
  const calls: string[][] = []
  const currentScreen = () => (typeof screen === 'function' ? screen() : screen) ?? ''
  // The fixture screen drives the pre-delivery gates. Once text is pasted, delivery is verified
  // against the pane's reaction: the native OpenCode box for an OpenCode pane, the generic composer
  // for the other-family control.
  const native = paneCommand === 'claude' ? null : createOpenCodeNativePane({ screen: currentScreen })
  const generic = createPaneCaptureStub({ claudeTargets: (target: string) => provider.familyOf(target) === 'claude' })
  let pasteSeen = false
  const provider = providerProcessFixture()
  const runner: TmuxRunner = (args) => {
    const evidence = provider.evidence(args)
    if (evidence) return evidence
    calls.push([...args])
    if (args[0] === 'paste-buffer') pasteSeen = true
    const emulated = native ? native(args) : pasteSeen ? generic(args) : null
    if (emulated) return emulated
    if (args[0] === 'capture-pane') {
      const current = typeof screen === 'function' ? screen() : screen
      return current === null ? { status: 1, stdout: '', stderr: 'no pane' } : { status: 0, stdout: current, stderr: '' }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: typeof paneCommand === 'function' ? paneCommand() : paneCommand, stderr: '' }
    // A live pane reports its width; the other-family Claude control needs it to place a one-line directed prompt.
    if (args[0] === 'display-message' && args.includes('#{pane_width}')) return { status: 0, stdout: '120\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0, tmuxDeliverySleeper: () => {}, tmuxRunner: runner,
    processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader
  })
  providers.set(service, provider)
  return { db, service, calls }
}

async function registerAgent(service: MemoryService, wsId: string, family: 'opencode' | 'claude', bound: boolean) {
  const session = `sess-${family}`
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family, roles: ['dev'], sessionId: session })
  if (!bound) return agent
  providers.get(service)?.declare({ id: namespacedPaneId(1), session: 'tns-oc', window: 0, index: 1, family })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: session, tmuxSessionName: 'tns-oc', primaryWindowIndex: 0, primaryPaneId: namespacedPaneId(1) })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id, sessionId: session, tmuxSessionName: 'tns-oc', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  return agent
}

const pasted = (calls: string[][]) => calls.some((call) => call[0] === 'paste-buffer')
const schedulerRows = (service: MemoryService, wsId: string) => service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)

async function manualPush(screen: string | null) {
  const { db, service, calls } = await newService(screen)
  try {
    const wsId = 'ws-oc-manual'
    service.upsertWorkspace({ id: wsId, title: 'OpenCode manual', paths: ['/tmp/ws-oc-manual'] })
    const agent = await registerAgent(service, wsId, 'opencode', true)
    calls.length = 0
    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [agent.id], prompt: 'c', dryRun: false })
    return { result, pasted: pasted(calls) }
  } finally {
    await db.close()
  }
}

test('manual push types into a bound OpenCode TUI only when its screen is idle', async () => {
  const idle = await manualPush(fixture('idle').join('\n'))
  assert.deepEqual(idle.result.refused, [])
  assert.equal(idle.result.sent.length, 1)
  assert.equal(idle.pasted, true)

  const expectations: Array<[string | null, string, boolean]> = [
    [fixture('busy').join('\n'), 'target_busy_agent_work_visible', false],
    [fixture('dialog').join('\n'), 'opencode_tui_pending_operator_decision', false],
    [fixture('idle').join('\n').replace('Ask anything... "What is the tech stack of this project?"', 'docs · update the cheatsheet'), 'user_input_present', false],
    ['$ ', 'opencode_tui_state_unknown', false],
    [null, 'opencode_tui_state_unknown', false]
  ]
  for (const [screen, reason, selfClearing] of expectations) {
    const pushed = await manualPush(screen)
    assert.deepEqual(pushed.result.sent, [], reason)
    assert.equal(pushed.result.refused.length, 1, reason)
    assert.equal(pushed.result.refused[0].reason, reason)
    assert.equal(pushed.result.refused[0].selfClearing, selfClearing, reason)
    assert.ok(pushed.result.refused[0].nextStep.length > 0, reason)
    assert.equal(pushed.pasted, false, `${reason} must not type into the pane`)
  }
})

test('a manual push never appends to an unsubmitted wake in the OpenCode box', async () => {
  // sendCheckInPromptAsync sets overrideUnackableWake (AC1 of task c89926ca), which lets the push
  // past the pending-wake gate. OpenCode appends a paste to the box rather than replacing it, and the
  // text already there cannot be proven to be ours, so delivery refuses before pasting (task
  // 611ce507) instead of submitting the old text with the new.
  const pendingWake = fixture('idle').join('\n').replace('Ask anything... "What is the tech stack of this project?"', 'codorq-wake: automated runtime check-in')
  const pushed = await manualPush(pendingWake)
  assert.equal(pushed.result.refused[0]?.reason, 'prompt_ownership_changed')
  assert.equal(pushed.pasted, false)
})

test('a headless native OpenCode identity is still refused as non-terminal by the manual push', async () => {
  const { db, service, calls } = await newService(fixture('idle').join('\n'))
  try {
    const wsId = 'ws-oc-headless'
    service.upsertWorkspace({ id: wsId, title: 'OpenCode headless', paths: ['/tmp/ws-oc-headless'] })
    const agent = await registerAgent(service, wsId, 'opencode', false)
    calls.length = 0
    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [agent.id], prompt: 'c', dryRun: false })
    assert.deepEqual(result.sent, [])
    assert.equal(result.refused[0]?.reason, 'no-terminal-control (non-terminal agent mode)')
    assert.equal(pasted(calls), false)
  } finally {
    await db.close()
  }
})

test('scheduler wake to a bound OpenCode TUI delivers on idle and records a skip on a modal dialog', async () => {
  for (const [name, expectDelivered, reason] of [['idle', true, ''], ['dialog', false, 'opencode_tui_pending_operator_decision'], ['busy', false, 'target_busy_agent_work_visible']] as const) {
    const { db, service, calls } = await newService(fixture(name).join('\n'))
    try {
      const wsId = `ws-oc-sched-${name}`
      service.upsertWorkspace({ id: wsId, title: 'OpenCode scheduler', paths: [`/tmp/${wsId}`] })
      const agent = await registerAgent(service, wsId, 'opencode', true)
      calls.length = 0
      service.createTask({
        listId: `work::workspace-${wsId}`, title: 'Assigned to OpenCode', status: 'ready', actorAgent: 'human',
        metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
      })
      await tick()
      assert.equal(pasted(calls), expectDelivered, name)
      if (!expectDelivered) {
        assert.ok(schedulerRows(service, wsId).some((row) => typeof row.message === 'string' && row.message.includes('Scheduler wake skipped') && row.message.includes(reason)), `${name} skip is recorded with ${reason}`)
      }
    } finally {
      await db.close()
    }
  }
})

test('the OpenCode screen gate is not applied to other families, which keep the generic gates', async () => {
  const { db, service, calls } = await newService(fixture('dialog').join('\n'), 'claude')
  try {
    const wsId = 'ws-oc-other-family'
    service.upsertWorkspace({ id: wsId, title: 'Other family', paths: ['/tmp/ws-oc-other-family'] })
    const agent = await registerAgent(service, wsId, 'claude', true)
    calls.length = 0
    // A Claude routine wake applies Claude's own composer gate (4965d4c5), never the OpenCode one,
    // and a screen that is not a Claude composer cannot prove an empty composer.
    const routine = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [agent.id], prompt: 'c', dryRun: false })
    assert.deepEqual(routine.refused.map(entry => entry.reason), ['target_claude_composer_unverified'])
    assert.equal(pasted(calls), false)
    calls.length = 0
    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [agent.id], prompt: 'Re-run the focused suite and report the result.', dryRun: false })
    assert.deepEqual(result.refused, [], 'the OpenCode dialog capture means nothing to the generic gates')
    assert.equal(pasted(calls), true)
  } finally {
    await db.close()
  }
})

test('an unsubmitted wake in an OpenCode box refuses both the scheduler wake and the override', async () => {
  const pendingWake = fixture('idle').join('\n').replace('Ask anything... "What is the tech stack of this project?"', 'codorq-wake: automated runtime check-in')
  const { db, service, calls } = await newService(pendingWake)
  try {
    const wsId = 'ws-oc-override'
    service.upsertWorkspace({ id: wsId, title: 'OpenCode override', paths: ['/tmp/ws-oc-override'] })
    const agent = await registerAgent(service, wsId, 'opencode', true)
    const binding = await service.getTerminalBinding(agent.id, wsId)
    const wake = (input: Record<string, unknown>) => (service as any).sendWakeToBindingAsync({
      workspaceId: wsId, agent, binding, target: 'tns-oc:0.1', taskId: 'task-x', title: 'Task', reason: 'test', ...input
    })
    calls.length = 0
    const refused = await wake({})
    assert.equal(refused.ok, false)
    assert.equal(refused.reason, 'target_pending_automated_wake_prompt')
    assert.equal(pasted(calls), false)

    calls.length = 0
    const overridden = await wake({ overrideUnackableWake: true })
    assert.equal(overridden.ok, false, 'the override passes the gate, but the box is not ours to append to')
    assert.equal(overridden.reason, 'prompt_ownership_changed')
    assert.equal(pasted(calls), false)
  } finally {
    await db.close()
  }
})

test('observed OpenCode 1.18.18 session footer wrap is idle with an empty box', () => {
  assert.deepEqual(detectOpenCodeTuiPaneState(fixture('idle-session-wrapped')), { state: 'idle' })
})

test('wrapped session footer retains draft, pending wake, busy and ambiguous-state refusals', () => {
  const idle = fixture('idle-session-wrapped')
  const typed = idle.map((line, index) => index === 1 ? '  ┃  docs · update the operator guide' : line)
  assert.equal(detectOpenCodeTuiPaneState(typed).state, 'user_input')
  const pending = idle.map((line, index) => index === 1 ? '  ┃  codorq-wake: automated runtime check-in' : line)
  assert.equal(detectOpenCodeTuiPaneState(pending).state, 'pending_wake')
  const busy = [...idle]
  busy[5] = busy[5].replace('45.9K (5%) · $0', match => 'esc interrupt'.padEnd(match.length))
  assert.equal(detectOpenCodeTuiPaneState(busy).state, 'busy')
  const misaligned = idle.map(line => line.includes('commands') ? ' ' + line : line)
  assert.equal(detectOpenCodeTuiPaneState(misaligned).state, 'unknown')
  assert.equal(detectOpenCodeTuiPaneState(idle.filter(line => !line.includes('commands'))).state, 'unknown')
  assert.equal(detectOpenCodeTuiPaneState(fixture('dialog')).state, 'pending_decision')
})

test('observed wrapped session composer submits assigned work once through the scheduler', async () => {
  const { db, service, calls } = await newService(fixture('idle-session-wrapped').join('\n'))
  try {
    const wsId = 'ws-oc-wrapped-assignment'
    service.upsertWorkspace({ id: wsId, title: 'Observed wrapped OpenCode composer', paths: ['/tmp/ws-oc-wrapped'] })
    const agent = await registerAgent(service, wsId, 'opencode', true)
    calls.length = 0
    service.createTask({ listId: `work::workspace-${wsId}`, title: 'Assigned native work', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['Native work is visible'], testPlan: ['Verify one wake'] } })
    await tick()
    assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 1)
    assert.equal(schedulerRows(service, wsId).filter(row => row.metadata?.kind === 'scheduler_wake_sent' && row.metadata?.terminalSubmission === 'verified').length, 1)
  } finally { await db.close() }
})

test('wrapped session preflight refuses changed drafts and changed native process without input', async () => {
  const idle = fixture('idle-session-wrapped').join('\n')
  const draft = fixture('idle-session-wrapped').map((line, index) => index === 1 ? '  ┃  preserve this operator draft' : line).join('\n')
  for (const scenario of ['draft', 'process'] as const) {
    let captures = 0
    let processReads = 0
    const { db, service, calls } = await newService(
      () => scenario === 'draft' && ++captures > 1 ? draft : idle,
      () => scenario === 'process' && ++processReads > 1 ? 'bash' : 'opencode'
    )
    try {
      const wsId = `ws-oc-wrapped-change-${scenario}`
      service.upsertWorkspace({ id: wsId, title: 'Changed native evidence', paths: ['/tmp/ws-oc-change'] })
      const agent = await registerAgent(service, wsId, 'opencode', true)
      const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [agent.id], prompt: 'c', dryRun: false })
      assert.equal(result.sent.length, 0)
      assert.equal(calls.some(c => c[0] === 'paste-buffer' || c[0] === 'send-keys'), false, scenario)
    } finally { await db.close() }
  }
})
