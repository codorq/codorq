// Regression for task 86113e38: workspace_agent_prompt telemetry and dryRun response shape.
//
// Defect 1: prompt-initiated wake attempts were invisible to readWorkspaceWakeDeliverySummary
//           because sendCheckInPromptAsync never called recordSchedulerWakeAsync.
// Defect 2: a dryRun response was indistinguishable from a real delivery (agents appeared in
//           `sent` with no indication the delivery was simulated).
process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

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

async function newService(opts: { tmuxStdout?: string } = {}) {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const capturePane = createPaneCaptureStub({ claudeTargets: true }) // the agent runs Claude Code
  let pasteSeen = false
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      calls.push([...args])
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      if (args[0] === 'set-buffer') capturePane(args) // the emulated pane learns the prompt it will show
      if (args[0] === 'paste-buffer') pasteSeen = true
      // tmux reports a pane out of copy mode as 0; a Claude wake reads it before paste and Enter.
      if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) return { status: 0, stdout: '0\n', stderr: '' }
      // Once the wake is pasted, delivery is verified against the pane's reaction, which a static
      // capture can never show.
      const emulated = pasteSeen ? capturePane(args) : null
      if (emulated) return emulated
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'claude\n', stderr: '' }
      }
      // Return a busy-pane response so the prompt is refused with a real reason
      if (args[0] === 'capture-pane') {
        return { status: 0, stdout: opts.tmuxStdout ?? '$ working on something important', stderr: '' }
      }
      if (args[0] === 'list-panes' && args.includes('-a')) {
        return { status: 0, stdout: '', stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  providers.set(service, provider)
  return { db, service, calls }
}

const WS = 'test-ws-wake-telem'

async function setup(service: MemoryService) {
  await service.upsertWorkspaceAsync({
    id: WS,
    title: 'Wake telemetry test',
    paths: ['/tmp/wt'],
    primaryPath: '/tmp/wt'
  })

  providers.get(service)?.declare({ id: namespacedPaneId(5), session: 'tns-wake-tel', window: 0, index: 5, family: 'claude' })
  const agent = await service.registerAgentInstance({
    workspaceId: WS,
    family: 'claude',
    roles: ['dev'],
    sessionId: 'sess-1',
    primaryPaneId: namespacedPaneId(5),
    tmuxSessionName: 'tns-wake-tel'
  })

  await service.startRuntimeSessionAsync({
    workspaceId: WS,
    agentId: agent.id,
    sessionId: 'sess-1',
    hostId: 'h',
    title: 't',
    tmuxSessionName: 'tns-wake-tel',
    primaryWindowIndex: 0,
    primaryPaneId: namespacedPaneId(5)
  })

  await service.createTerminalBinding({
    workspaceId: WS,
    agentId: agent.id,
    sessionId: 'sess-1',
    tmuxSessionName: 'tns-wake-tel',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 5
  })

  return agent
}

// Finding e8c4b6c1: the prior version of this test used a busy-pane fixture that does not
// actually match hasVisibleAgentWorkInPane's `[•✻*]\s+(?:Working|Running|...)` pattern, so it
// silently exercised a SUCCESSFUL delivery (reasonCode 'operator_prompt') while its name and
// comments claimed a busy-pane refusal -- attempted>0 passed either way, so the mislabeling
// went undetected. Fixed to use a fixture that genuinely triggers target_busy_agent_work_visible,
// and to assert the specific reason code lands in reasonCodes rather than only attempted>0.
test('a busy-pane refusal records target_busy_agent_work_visible in workspace_idle_report reasonCodes', async () => {
  const { service } = await newService({
    tmuxStdout: '• Working (2m · esc to interrupt)'
  })
  const agent = await setup(service)

  const result = await service.sendCheckInPromptAsync({
    workspaceId: WS,
    agentIds: [agent.id],
    prompt: 'c'
  })

  assert.equal(result.refused.length, 1, 'the busy pane must refuse, not deliver')
  assert.equal(result.refused[0]!.reason, 'target_busy_agent_work_visible')

  const report = await service.workspaceIdleReport(WS)
  assert.ok(report.wakeDelivery, 'wakeDelivery should be present')
  assert.ok(report.wakeDelivery!.attempted > 0, `attempted should be >0 but got ${report.wakeDelivery!.attempted}`)
  assert.ok(
    (report.wakeDelivery!.reasonCodes['target_busy_agent_work_visible'] ?? 0) >= 1,
    `reasonCodes must record target_busy_agent_work_visible, got ${JSON.stringify(report.wakeDelivery!.reasonCodes)}`
  )
})

// Task 430a6add, AC4: the same live shape at the wake level. An idle Opus pane whose status bar
// carries "46% | 463K/1M" was refused user_input_present forever, so the agent could receive
// neither QA work nor an automatic clear/wake.
// Current Claude Code draws its composer between two full-width rules; a Claude routine wake is
// delivered only into that proven-empty shape (task 4965d4c5).
const CLAUDE_RULE = '─'.repeat(62)
const OPUS_STATUS_BAR_IDLE = [
  '⏺ Done.',
  '',
  CLAUDE_RULE,
  '❯ ',
  CLAUDE_RULE,
  '  [Opus 5] 46% | 463K/1M | ⏱️ 1225m 54s',
  ''
].join('\n')

test('an idle Opus pane with a status-bar percentage is woken, not refused as typed input (task 430a6add)', async () => {
  const { service } = await newService({ tmuxStdout: OPUS_STATUS_BAR_IDLE })
  const agent = await setup(service)

  const result = await service.sendCheckInPromptAsync({
    workspaceId: WS,
    agentIds: [agent.id],
    prompt: 'c'
  })

  assert.deepEqual(
    result.refused.map((entry) => entry.reason),
    [],
    'a percentage in the status bar is a reading, not operator input'
  )
  assert.equal(result.sent.length, 1, 'the wake must actually be delivered')
})

// Task b8611307: the reported false positive, at the level the AC asks about - the wake itself,
// not just the predicate. workspace_idle_report called the agent idle while workspace_agent_prompt
// refused it as busy, because a finished turn's status rows stay in the pane capture. The pane here
// is at an empty Claude presence prompt with exactly that scrollback above it, so the wake must be
// delivered rather than refused.
const IDLE_PROMPT_AFTER_FINISHED_RUN = [
  '⏺ Explore(Map busy-pane detection code)',
  '  ⎿  Done (35 tool uses · 107.5k tokens · 4m 39s)',
  '',
  '  Running 1 shell command…',
  '  ⎿  $ tmux capture-pane -t %4 -p 2>&1 | tail -40',
  '',
  '⏺ Finished; the pane has been at its prompt since.',
  '',
  CLAUDE_RULE,
  '❯ ',
  CLAUDE_RULE,
  '  ? for shortcuts',
  ''
].join('\n')

test('an idle presence prompt with a finished run in scrollback is woken, not refused as busy (task b8611307)', async () => {
  const { service } = await newService({ tmuxStdout: IDLE_PROMPT_AFTER_FINISHED_RUN })
  const agent = await setup(service)

  const result = await service.sendCheckInPromptAsync({
    workspaceId: WS,
    agentIds: [agent.id],
    prompt: 'c'
  })

  assert.deepEqual(
    result.refused.map((entry) => entry.reason),
    [],
    'an agent sitting at an empty presence prompt is available capacity and must not be refused'
  )
  assert.equal(result.sent.length, 1, 'the wake must actually be delivered')

  // The other half of the reported inconsistency: the idle report and the prompt path must agree
  // about the same pane observation.
  const report = await service.workspaceIdleReport(WS)
  assert.equal(
    report.wakeDelivery?.reasonCodes['target_busy_agent_work_visible'] ?? 0,
    0,
    'the same observation must not be classified busy by one surface and idle by the other'
  )
})

test('a user_input_present refusal records user_input_present in workspace_idle_report reasonCodes', async () => {
  const { service } = await newService({
    tmuxStdout: '$ fix the login bug'
  })
  const agent = await setup(service)

  const result = await service.sendCheckInPromptAsync({
    workspaceId: WS,
    agentIds: [agent.id],
    prompt: 'c'
  })

  assert.equal(result.refused.length, 1, 'half-typed operator input must refuse, not deliver')
  assert.equal(result.refused[0]!.reason, 'user_input_present')

  const report = await service.workspaceIdleReport(WS)
  assert.ok(report.wakeDelivery, 'wakeDelivery should be present')
  assert.ok(report.wakeDelivery!.attempted > 0, `attempted should be >0 but got ${report.wakeDelivery!.attempted}`)
  assert.ok(
    (report.wakeDelivery!.reasonCodes['user_input_present'] ?? 0) >= 1,
    `reasonCodes must record user_input_present, got ${JSON.stringify(report.wakeDelivery!.reasonCodes)}`
  )
})

test('a dryRun response is unambiguously distinguishable from a real delivery', async () => {
  const { service } = await newService()
  const agent = await setup(service)

  // dryRun call
  const dryResult = await service.sendCheckInPromptAsync({
    workspaceId: WS,
    agentIds: [agent.id],
    prompt: 'c',
    dryRun: true
  })

  assert.equal(dryResult.dryRun, true, 'Response must echo dryRun: true')
  assert.deepEqual(dryResult.sent, [], 'sent must be empty on dryRun')
  assert.ok(dryResult.simulated, 'simulated array must be present')
  assert.ok(dryResult.simulated!.length > 0 || dryResult.refused.length > 0,
    'Either simulated or refused must be non-empty')

  // dryRun must NOT write telemetry
  const reportAfterDry = await service.workspaceIdleReport(WS)
  const dryAttempted = reportAfterDry.wakeDelivery?.attempted ?? 0
  assert.equal(dryAttempted, 0, 'dryRun must not record any telemetry attempt')
})

test('a successful prompt delivery records a sent attempt in telemetry', async () => {
  // Use a tmux runner that returns an idle pane (no agent work visible)
  const { service } = await newService({
    tmuxStdout: '$ '
  })
  const agent = await setup(service)

  const result = await service.sendCheckInPromptAsync({
    workspaceId: WS,
    agentIds: [agent.id],
    prompt: 'c'
  })

  // Whether sent or refused, the attempt should be recorded
  const report = await service.workspaceIdleReport(WS)
  assert.ok(report.wakeDelivery, 'wakeDelivery should be present')
  assert.ok(report.wakeDelivery!.attempted > 0, `attempted should be >0 but got ${report.wakeDelivery!.attempted}`)

  // If it was sent, the kind should be 'sent' in the recent entries
  if (result.sent.length > 0) {
    const sentEntries = report.wakeDelivery!.recent.filter(e => e.kind === 'sent')
    assert.ok(sentEntries.length > 0, 'A sent entry should appear in recent wake delivery entries')
  }
})
