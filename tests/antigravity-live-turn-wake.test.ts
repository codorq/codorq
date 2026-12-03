// Task 462f541f. The operator watched ag-codorq-beta (pane %364) receive codorq-wake text in its
// composer while Gemini was still "Calling MCP tool" after review_finding_update, task_update,
// channel_post and workspace_my_work. Runtime telemetry at 08:04 shows the shape: a role_ready wake
// pasted and pressed Enter five times (target_busy_prompt_still_pending), and an auto_continue wake
// fired by the agent's own handoff pasted and left the text unsubmitted (prompt_insertion_unverified).
// Both had passed the pre-injection busy check, and neither carried an override.
//
// The handoff had already moved the task out of an active status, so the durable occupation gate had
// nothing to find; only the pane could show the turn was still running. Antigravity renders its
// in-progress label as a glyph followed by a multi-word gerund ("Calling MCP tool", "Reading
// resource", "Checking command" in the agy label table), which the single-word spinner pattern
// never matched, and its "esc to cancel" footer, shown only while a turn runs, was not consulted.
//
// The frames are assembled from Antigravity's own rendering: the verbatim %384 layout (spinner row
// above the ruled composer, footer below), the label string from the agy binary, and %364's live
// idle footer and finished tool rows. No verbatim operator capture was preserved.
process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { AUTOMATED_WAKE_PROMPT, MemoryService } from '../src/core/service.js'
import { hasVisibleAgentWorkInPane, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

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

const RULE = '─'.repeat(49)
const FOOTER_MODEL = 'Gemini 3.8 Flash · medium'

const HISTORY = [
  '  • myInProgress: 0',
  '  • readyForMyRoles: 0',
  '',
  '● codorq/review_finding_update({"findingId":"9f2b...',
  ')',
  '● codorq/task_update({"taskId":"67e2d367-20c2-4...',
  ')',
  '● codorq/channel_post({"topic":"workspace/codorq...',
  ')'
]

const BUSY_CALLING_MCP_TOOL = [
  ...HISTORY,
  '',
  '⣷  Calling MCP tool...',
  RULE,
  '> ',
  RULE,
  `esc to cancel                  ${FOOTER_MODEL}`,
  ''
].join('\n')

const IDLE = [
  ...HISTORY,
  '',
  '  Handoff recorded; standing by.',
  '',
  RULE,
  '> ',
  RULE,
  `\t\t\t${FOOTER_MODEL}`,
  ''
].join('\n')

const IDLE_WITH_WAKE = [
  ...HISTORY,
  '',
  '  Handoff recorded; standing by.',
  '',
  RULE,
  `> ${AUTOMATED_WAKE_PROMPT}`,
  RULE,
  `\t\t\t${FOOTER_MODEL}`,
  ''
].join('\n')

const SUBMITTED = [
  `> ${AUTOMATED_WAKE_PROMPT}`,
  '⣷  Working...',
  RULE,
  '> ',
  RULE,
  `esc to cancel                  ${FOOTER_MODEL}`,
  ''
].join('\n')

function staticRunner(screen: string): TmuxRunner {
  return (args) => args[0] === 'capture-pane'
    ? { status: 0, stdout: screen, stderr: '' }
    : { status: 0, stdout: '', stderr: '' }
}

test('an Antigravity pane mid tool call is visibly busy', () => {
  assert.equal(hasVisibleAgentWorkInPane('%364', staticRunner(BUSY_CALLING_MCP_TOOL)), true)
})

test('every multi-word Antigravity progress label reads as work, with either ellipsis form', () => {
  for (const label of ['Calling MCP tool...', 'Reading resource…', 'Checking command...', 'Generating image...']) {
    // The footer alone would already mark the turn; drop it so the label row is what is tested.
    const screen = BUSY_CALLING_MCP_TOOL.replace('Calling MCP tool...', label).replace(`esc to cancel                  ${FOOTER_MODEL}`, FOOTER_MODEL)
    assert.equal(hasVisibleAgentWorkInPane('%364', staticRunner(screen)), true, label)
  }
})

test('the "esc to cancel" footer marks a live Antigravity turn even when the label row is off screen', () => {
  const screen = BUSY_CALLING_MCP_TOOL.replace('⣷  Calling MCP tool...\n', '')
  assert.equal(hasVisibleAgentWorkInPane('%364', staticRunner(screen)), true)
})

test('a settled Antigravity pane is not busy, including one whose prose ends in an ellipsis', () => {
  assert.equal(hasVisibleAgentWorkInPane('%364', staticRunner(IDLE)), false)
  const prose = IDLE.replace('  Handoff recorded; standing by.', '• Standing by in Presence Mode.')
  assert.equal(hasVisibleAgentWorkInPane('%364', staticRunner(prose)), false)
  const trailing = IDLE.replace('  Handoff recorded; standing by.', '  Waiting for the lead to route the next task...')
  assert.equal(hasVisibleAgentWorkInPane('%364', staticRunner(trailing)), false)
})

function fakePane() {
  const calls: string[][] = []
  const pane = { busy: true, pasted: false, submitted: false }
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'agy\n', stderr: '' }
    if (args[0] === 'paste-buffer') pane.pasted = true
    if (args[0] === 'send-keys' && (args.includes('Enter') || args.includes('C-m')) && pane.pasted) pane.submitted = true
    if (args[0] === 'capture-pane') {
      const screen = pane.busy
        ? BUSY_CALLING_MCP_TOOL
        : pane.submitted ? SUBMITTED : pane.pasted ? IDLE_WITH_WAKE : IDLE
      return { status: 0, stdout: screen, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  return { calls, pane, runner }
}

const typedIntoPane = (calls: string[][]) =>
  calls.filter((call) => call[0] === 'paste-buffer' || call[0] === 'send-keys')

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function setup(runner: TmuxRunner) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    tmuxRunner: runner
  })
  const wsId = 'ws-agy-live-turn'
  service.upsertWorkspace({ id: wsId, title: 'Antigravity live turn', paths: ['/tmp/ws-agy-live-turn'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev', 'reviewer'], sessionId: 'sess-agy' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-agy' })
  const task = service.createTask({
    listId: `work::workspace-${wsId}`,
    title: 'Antigravity reviewed task',
    status: 'ready',
    actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
  await tick()
  service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: agent.id })
  await tick()
  // The handoff's self-review is not executable for its author. Supply separate
  // implementation work so auto-continue reaches the live-pane busy guard.
  service.createTask({
    listId: `work::workspace-${wsId}`,
    title: 'Antigravity next implementation task',
    status: 'ready',
    actorAgent: 'human',
    metadata: { workspaceId: wsId, assignedAgentId: agent.id, requiredRoles: ['dev'],
      executionReady: true, acceptanceCriteria: ['Continue only at an idle prompt'], testPlan: ['Check busy and idle captures'] }
  })
  const binding = await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'sess-agy',
    tmuxSessionName: 'tns-agy-live-turn',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 4
  })
  return { db, service, wsId, agent, task, binding, target: 'tns-agy-live-turn:1.4' }
}

test('a handoff made mid-turn does not type the auto-continue wake into the still-running pane', async () => {
  const { calls, pane, runner } = fakePane()
  const { db, service, wsId, agent, task } = await setup(runner)
  try {
    calls.length = 0
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: agent.id })
    await tick()

    assert.deepEqual(typedIntoPane(calls), [], 'no wake text or control key may reach a pane that is calling an MCP tool')
    assert.equal(pane.pasted, false)
    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(rows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('reason target_busy_agent_work_visible')
    ), 'the refusal names the busy pane, not an active task or an override')
  } finally {
    await db.close()
  }
})

test('refusals name active task or busy pane, repeat without resending, and the idle pane is woken once', async () => {
  const { calls, pane, runner } = fakePane()
  const { db, service, wsId, agent, task, binding, target } = await setup(runner)
  try {
    const wake = () => (service as any).sendWakeToBindingAsync({
      workspaceId: wsId, agent, binding, target, taskId: `scheduler-${agent.id}`, title: 'Idle tick', reason: 'idle_tick'
    })
    calls.length = 0
    assert.deepEqual(await wake(), { ok: false, reason: 'stale_selection_agent_now_occupied' }, 'while the task is active, the durable record refuses first')

    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: agent.id })
    await tick()
    for (let attempt = 0; attempt < 3; attempt++) {
      assert.deepEqual(await wake(), { ok: false, reason: 'target_busy_agent_work_visible' })
    }
    assert.deepEqual(typedIntoPane(calls), [], 'suppressed wakes never resend into the busy pane')

    pane.busy = false
    assert.deepEqual(await wake(), { ok: true }, 'a genuinely idle prompt receives the wake')
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1)
    assert.ok(calls.some((call) => call[0] === 'send-keys' && call.includes(target)), 'and it is submitted')
  } finally {
    await db.close()
  }
})

test('only an explicit busy-pane override reaches the pane mid-turn', async () => {
  const { calls, runner } = fakePane()
  const { db, service, wsId, agent, binding, target } = await setup(runner)
  try {
    calls.length = 0
    await (service as any).sendWakeToBindingAsync({
      workspaceId: wsId,
      agent,
      binding,
      target,
      taskId: `context-clear:${agent.id}`,
      title: 'Hard context directive',
      reason: 'context_clear',
      overrideUnackableWake: true,
      allowBusyPaneDelivery: true
    })
    assert.equal(
      calls.filter((call) => call[0] === 'paste-buffer').length,
      1,
      'the hard context directive is the one exemption, and it is opted into explicitly'
    )
  } finally {
    await db.close()
  }
})
