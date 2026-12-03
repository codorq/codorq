// Task cc318fd1, findings 515e2554 and 8c5ab384. A codorq-clear directive whose paste was not
// verified stays in the Claude composer. Nothing else submits it, and every later clear tick used
// to read it as operator input and defer as user_input_present, while a task wake to the same pane
// was deduped as self-clearing and never rerouted. These drive the real delivery path the context
// policy uses (injectCompactDirectiveAsync -> sendWakeToBindingAsync) against a scripted pane.
process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { formatClearDirective } from '../src/core/context-policy.js'
import { isSelfClearingWakeDedupeReason, describeWakeRefusal } from '../src/core/wake-refusal.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { classifyPaneForRedrive, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

const WIDTH = 61
const RULE = '─'.repeat(WIDTH)
const FOOTER = [
  RULE,
  '   [Opus 5.5 (1M context)] 📁 codorq | 🌿 docs/sample-l…',
  '   █████░░░░░ 51% | 511K/1M | ⏱️ 112m 02s',
  '  ⏵⏵ auto mode on (shift+tab to cycle)'
]
const TRANSCRIPT = ['⏺ Nothing to claim, staying in presence mode.', '']

function composer(text: string): string[] {
  const rows: string[] = []
  let row = ''
  for (const word of text.split(' ')) {
    if (row && row.length + 1 + word.length > WIDTH - 2) {
      rows.push(row)
      row = word
    } else {
      row = row ? `${row} ${word}` : word
    }
  }
  if (row) rows.push(row)
  return rows.map((line, index) => (index === 0 ? `❯ ${line}` : `  ${line}`))
}

const pane = (composerText: string, above: string[] = TRANSCRIPT) =>
  [...above, RULE, ...composer(composerText), ...FOOTER, ''].join('\n')

const IDLE = [...TRANSCRIPT, RULE, '❯ ', ...FOOTER, ''].join('\n')
const WAKE_PROMPT =
  'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

const isSubmitKey = (call: readonly string[]) => call[0] === 'send-keys' && (call.includes('C-m') || call.includes('Enter'))

// The pane holds `screen` until a submit key arrives, then shows an idle composer.
async function setup(screen: string) {
  const calls: string[][] = []
  let submitted = false
  const provider = providerProcessFixture()
  const runner: TmuxRunner = (args) => {
    const evidence = provider.evidence(args)
    if (evidence) return evidence
    calls.push([...args])
    if (isSubmitKey(args)) submitted = true
    if (args[0] === 'capture-pane') return { status: 0, stdout: submitted ? IDLE : screen, stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude', stderr: '' }
    if (args[0] === 'display-message') return { status: 0, stdout: '0', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0, tmuxDeliverySleeper: () => {}, tmuxRunner: runner,
    processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader
  })
  const wsId = 'ws-stranded-directive'
  service.upsertWorkspace({ id: wsId, title: 'Stranded directive', paths: ['/tmp/ws-stranded-directive'] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-claude' })
  provider.declare({ id: namespacedPaneId(1), session: 'tns-cl', window: 0, index: 1, family: 'claude' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-claude', tmuxSessionName: 'tns-cl', primaryWindowIndex: 0, primaryPaneId: namespacedPaneId(1) })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-claude', tmuxSessionName: 'tns-cl', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  const binding = await (service as any).getTerminalBinding(agent.id, wsId)
  calls.length = 0
  const deliverClear = (prompt: string) =>
    (service as any).contextPolicyDeps().injectCompactDirectiveAsync({ agent, binding, prompt, action: 'clear' })
  const deliverWake = (prompt: string) =>
    (service as any).sendWakeToBindingAsync({
      workspaceId: wsId, agent, binding, target: 'tns-cl:0.1', prompt,
      taskId: 'task-1', title: 'role-ready wake', reason: 'role_ready'
    })
  const schedulerReasons = () =>
    service.listChannelHistory(`workspace/${wsId}/scheduler`, 50).map((row: any) => String(row.metadata?.reason ?? row.message))
  return { db, calls, deliverClear, deliverWake, schedulerReasons }
}

const pasted = (calls: string[][]) => calls.some((call) => call[0] === 'paste-buffer')

test('a stranded clear directive is submitted with exactly one Enter on the next clear tick', async () => {
  const directive = formatClearDirective(51)
  const { db, calls, deliverClear, schedulerReasons } = await setup(pane(directive))
  try {
    const result = await deliverClear(directive)
    assert.deepEqual(result, { ok: true })
    assert.equal(calls.filter(isSubmitKey).length, 1, 'exactly one Enter')
    assert.equal(pasted(calls), false, 'nothing is pasted on top of the stranded directive')
    const reasons = schedulerReasons().join('\n')
    assert.match(reasons, /stranded_runtime_directive_submitted/)
    assert.doesNotMatch(reasons, /user_input_present/)
  } finally {
    await db.close()
  }
})

test('a directive stranded at an earlier percentage is still recognised as the runtime\'s own', async () => {
  const { db, calls, deliverClear } = await setup(pane(formatClearDirective(51)))
  try {
    assert.deepEqual(await deliverClear(formatClearDirective(53)), { ok: true })
    assert.equal(calls.filter(isSubmitKey).length, 1)
    assert.equal(pasted(calls), false)
  } finally {
    await db.close()
  }
})

test('the live ~700-character directive wrapped past the scan window is recovered the same way', async () => {
  const live = 'codorq-clear: context at 51% and you are between tasks — persist continuation state (capture_checkpoint with activeTaskId/status/nextSteps and actorAgentId set to your CODORQ_AGENT_ID, + memory_post_status) and confirm capture_checkpoint answered perAgentCheckpoint:"written". That is your whole part: clearing the pane is the operator\'s action, not yours, so do not attempt a slash command and do not repeat the checkpoint if you have already written one for this boundary. Say in one line that you are checkpointed and waiting for the clear, then continue or idle; after the clear, re-onboard with c. Do NOT /compact: at a task boundary your conversation holds nothing that is not already durable in Codorq, and a clear costs no summary and restores no stale skill bodies.'
  const { db, calls, deliverClear } = await setup(pane(live))
  try {
    assert.deepEqual(await deliverClear(live), { ok: true })
    assert.equal(calls.filter(isSubmitKey).length, 1)
  } finally {
    await db.close()
  }
})

test('operator text in the composer is never submitted by a clear tick', async () => {
  const { db, calls, deliverClear, schedulerReasons } = await setup(pane('please hold on, I am still reviewing the diff before you clear'))
  try {
    const result = await deliverClear(formatClearDirective(51))
    assert.equal(result.ok, false)
    assert.equal(calls.filter(isSubmitKey).length, 0, 'no Enter on operator text')
    assert.equal(pasted(calls), false)
    assert.match(schedulerReasons().join('\n'), /user_input_present/)
  } finally {
    await db.close()
  }
})

test('an operator edit appended to a stranded directive is not submitted', async () => {
  const { db, calls, deliverClear } = await setup(pane(`${formatClearDirective(51)} wait, not yet`))
  try {
    const result = await deliverClear(formatClearDirective(51))
    assert.equal(result.ok, false)
    assert.equal(calls.filter(isSubmitKey).length, 0)
  } finally {
    await db.close()
  }
})

test('an operator paragraph typed below a blank composer row is not submitted', async () => {
  const screen = [...TRANSCRIPT, RULE, ...composer(formatClearDirective(51)), '', '  wait, do not clear yet', ...FOOTER, ''].join('\n')
  const { db, calls, deliverClear } = await setup(screen)
  try {
    const result = await deliverClear(formatClearDirective(51))
    assert.equal(result.ok, false)
    assert.equal(calls.filter(isSubmitKey).length, 0)
  } finally {
    await db.close()
  }
})

test('a stranded directive on a busy pane is not submitted', async () => {
  const busyAbove = [...TRANSCRIPT, '✻ Checkpointing… (3s · ↓ 120 tokens)']
  const { db, calls, deliverClear } = await setup(pane(formatClearDirective(51), busyAbove))
  try {
    const result = await deliverClear(formatClearDirective(51))
    assert.equal(result.ok, false)
    assert.equal(calls.filter(isSubmitKey).length, 0)
  } finally {
    await db.close()
  }
})

test('a task wake to a pane holding a stranded directive gets a named refusal that reroutes', async () => {
  const { db, calls, deliverWake } = await setup(pane(formatClearDirective(51)))
  try {
    const result = await deliverWake(WAKE_PROMPT)
    assert.deepEqual(result, { ok: false, reason: 'target_stranded_runtime_directive' })
    assert.equal(pasted(calls), false)
    assert.equal(calls.filter(isSubmitKey).length, 0, 'a task wake never submits runtime text it did not deliver')
    assert.equal(isSelfClearingWakeDedupeReason(result.reason), false, 'dispatch must reroute, not hold the agent as occupied')
    assert.match(describeWakeRefusal(result.reason).nextStep, /Submit or clear it/)
  } finally {
    await db.close()
  }
})

// The Codex composer has no closing rule: a blank row and the model footer follow it. The composer
// read must still end at that blank row, or the footer joins the content and the wake redrive can
// never match on Codex panes.
test('a Codex composer followed by a blank row and its footer still reads as the exact prompt', () => {
  const lines = [
    '─ Worked for 1m 22s ──────────────────────────────────────────────────────',
    ' ',
    '› codorq-wake: automated runtime check-in (not operator-typed) — run',
    '  workspace_my_work, then resume assigned work',
    ' ',
    '  gpt-5.6-terra medium · ~/code/codorq',
    ''
  ]
  const facts = classifyPaneForRedrive({ lines, styledLines: null }, WAKE_PROMPT)
  assert.equal(facts.readable && facts.composer, 'exact_prompt')
})
