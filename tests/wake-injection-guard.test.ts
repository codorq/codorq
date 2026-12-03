process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService, AUTOMATED_WAKE_PROMPT, VERBOSE_AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { PaneProcessLister, TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { metadataView } from './support/task-metadata.js'
import { parseCheckInRoleRequest } from '../src/agents/onboarding.js'
import * as wakeSubmission from '../src/core/wake-submission.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

// Heartbeat backdating must be written the way production writes timestamps:
// ISO-8601 with Z. The previous SQLite datetime('now', ...) produced a TZ-less
// string that JS Date.parse reads as LOCAL time, so in any non-UTC timezone the
// backdate was silently inflated by the UTC offset - these tests passed locally
// (UTC+2 made 70s look like ~2h) and failed in CI (UTC), where 70s was honestly
// inside the 120s wakeLeadActivityWindowMs and the pane never read as idle.
function backdatedIso(ms = 180_000): string {
  return new Date(Date.now() - ms).toISOString()
}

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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function recordingWakeRunner(calls: string[][], priorTranscript?: string, family: 'claude' | 'codex' = 'claude'): TmuxRunner {
  const buffers = new Map<string, string>()
  const pendingByTarget = new Map<string, string>()
  const submittedByTarget = new Map<string, string>()
  return args => {
    calls.push([...args])
    const target = args[args.indexOf('-t') + 1]
    let stdout = ''
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) stdout = '0'
    if (args[0] === 'set-buffer') buffers.set(args[2], args[4])
    if (args[0] === 'delete-buffer') buffers.delete(args[2])
    if (args[0] === 'paste-buffer') {
      const text = buffers.get(args[args.indexOf('-b') + 1])
      if (text) pendingByTarget.set(target, text)
    }
    if (args[0] === 'send-keys' && ['C-m', 'Enter'].includes(args.at(-1) ?? '')) {
      const text = pendingByTarget.get(target)
      if (text) {
        pendingByTarget.delete(target)
        submittedByTarget.set(target, text)
      }
    }
    if (args[0] === 'capture-pane') {
      const submitted = submittedByTarget.get(target)
      submittedByTarget.delete(target)
      const pending = pendingByTarget.get(target) ?? ''
      stdout = family === 'claude'
        ? claudeComposer(pending, submitted ? `> ${submitted}\n✻ Working…` : priorTranscript)
        : `${submitted ? `> ${submitted}\n• Working (0s • esc to interrupt)\n` : ''}› ${pending}\n`
    }
    return { status: 0, stdout, stderr: '' }
  }
}

async function newService(opts: { tmuxRunner?: TmuxRunner; panePromptMaxBytes?: number; dataDir?: string;
  processLister?: PaneProcessLister; processStartTimeReader?: (pid: number) => string | null
  /** Width the default runner reports for #{pane_width}; unset keeps width derived from the composer. */
  paneWidth?: number; family?: 'claude' | 'codex' } = {}) {
  const calls: string[][] = []
  const deliveryWaits: number[] = []
  const defaultTmuxRunner = recordingWakeRunner(calls, undefined, opts.family)
  const db = await createTestMemoryDb()
  const configuredRunner = opts.tmuxRunner
  const provider = providerProcessFixture()
  const tmuxRunner: TmuxRunner = (args) => {
    // The default runner records every call as an injection witness, so fixture topology
    // answers stay out of it; a suite-supplied runner sees and may answer every call itself.
    const evidence = configuredRunner ? null : provider.evidence(args)
    if (evidence) return evidence
    if (!configuredRunner && opts.paneWidth !== undefined && args[0] === 'display-message' && args.includes('#{pane_width}')) {
      calls.push([...args])
      return { status: 0, stdout: `${opts.paneWidth}\n`, stderr: '' }
    }
    const result = configuredRunner ? provider.merge(args, configuredRunner(args)) : defaultTmuxRunner(args)
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      if (result.status === 0 && !result.stdout.trim()) return { ...result, stdout: `${opts.family ?? 'claude'}\n` }
    }
    return result
  }
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    tmuxDeliverySleeper: (ms) => { deliveryWaits.push(ms) },
    panePromptMaxBytes: opts.panePromptMaxBytes,
    processLister: (pid) => [...provider.processLister(pid), ...(opts.processLister?.(pid) ?? [])],
    processStartTimeReader: opts.processStartTimeReader ?? provider.processStartTimeReader,
    // A private data dir by default (task 9852b5e9): the Claude turn-lease check otherwise reads the
    // operator's real ~/.codorq/turn-activity, so a live pane sharing a fixture pane id reads busy.
    dataDir: opts.dataDir ?? mkdtempSync(join(tmpdir(), 'codorq-wig-data-')),
    tmuxRunner,
    // Explicit pure-fixture bridge; production never wraps a synchronous native runner.
    tmuxRunnerAsync: async args => tmuxRunner(args)
  })
  providers.set(service, provider)
  return { db, service, calls, deliveryWaits }
}

async function registerBoundAgent(
  service: MemoryService,
  wsId: string,
  session: string,
  tmux: { name: string; win: number; pane: number },
  roles: Array<'lead' | 'dev' | 'reviewer' | 'qa'> = ['dev'],
  family: 'claude' | 'codex' = 'claude'
) {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family, roles, sessionId: session })
  providers.get(service)?.declare({ id: namespacedPaneId(tmux.pane), session: tmux.name, window: tmux.win, index: tmux.pane, family })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: tmux.name,
    primaryWindowIndex: tmux.win,
    primaryPaneId: namespacedPaneId(tmux.pane)
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: tmux.name,
    tmuxWindowIndex: tmux.win,
    tmuxPaneIndex: tmux.pane
  })
  return agent
}

function createReadyAssignedTask(service: MemoryService, wsId: string, agentId: string, title: string) {
  return service.createTask({
    listId: `work::workspace-${wsId}`,
    title,
    status: 'ready',
    actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agentId, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
}

function claudeComposer(content: string, transcript = '✻ previous agent output'): string {
  const rule = '─'.repeat(78)
  return [
    transcript,
    rule,
    `❯ ${content}`,
    rule,
    '  ? for shortcuts',
    ''
  ].join('\n')
}

const schedulerRows = (service: MemoryService, wsId: string) =>
  service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)

// Task creation starts assigned wakes without awaiting them. Observe the actual promises,
// including the second delivery queued behind the pane lock, rather than one timer turn.
function trackAssignedWakes(service: MemoryService): () => Promise<void> {
  const runtime = service as any
  const original = runtime.maybeWakeAssignedAgentForTaskAsync.bind(service)
  const attempts: Promise<void>[] = []
  runtime.maybeWakeAssignedAgentForTaskAsync = (...args: unknown[]) => {
    const attempt = original(...args)
    attempts.push(attempt)
    return attempt
  }
  return async () => {
    await tick()
    assert.equal(attempts.length, 2, 'both task-created wake attempts must start')
    await Promise.all(attempts)
  }
}

test('assigned-agent wake is suppressed while the workspace is paused', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-paused'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard paused', paths: ['/tmp/ws-wig-paused'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-p', win: 0, pane: 1 })
    await service.setWorkspaceStatusAsync(wsId, 'paused')
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Paused assigned task')
    await tick()

    assert.equal(calls.length, 0, 'no tmux injection into a paused workspace pane')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('workspace paused: automated wake suppressed')
      ),
      'paused suppression must record source-marked skipped evidence'
    )
  } finally {
    await db.close()
  }
})

test('three assigned zero-delivery wake cycles raise a fleet stall, then a send clears the streak', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-wig-zero-delivery-stall'
    service.upsertWorkspace({ id: wsId, title: 'Zero delivery stall', paths: ['/tmp/ws-wig-zero-delivery-stall'] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    const task = await createReadyAssignedTask(service, wsId, agent.id, 'Zero delivery assigned task')
    for (let cycle = 0; cycle < 3; cycle++) {
      await (service as any).recordSchedulerWakeAsync({
        workspaceId: wsId,
        kind: 'skipped',
        title: task.title,
        agent,
        target: 'tns-codorq-zero:0.1',
        reason: 'unrecognised_pane_process',
        taskId: task.id
      })
      const stall = await (service as any).detectLeadActionStallAsync(wsId)
      if (cycle < 2) assert.equal(stall.reasons.some((reason: string) => reason.includes('sustained zero-delivery')), false)
      else assert.equal(stall.reasons.some((reason: string) => reason.includes('sustained zero-delivery')), true)
    }
    await (service as any).recordSchedulerWakeAsync({
      workspaceId: wsId,
      kind: 'sent',
      title: task.title,
      agent,
      target: 'tns-codorq-zero:0.1',
      reason: 'recovered',
      taskId: task.id
    })
    const recovered = await (service as any).detectLeadActionStallAsync(wsId)
    assert.equal(recovered.reasons.some((reason: string) => reason.includes('sustained zero-delivery')), false)
  } finally {
    await db.close()
  }
})
test('assigned-agent wake is suppressed while the agent is waiting_for_human', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-waiting'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard waiting', paths: ['/tmp/ws-wig-waiting'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-w', win: 0, pane: 1 })
    service.updateAgentInstance({ agentId: dev.id, metadata: { activityState: 'waiting_for_human', waitingForHumanReason: 'Pending approval' } })
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Waiting assigned task')
    await tick()

    assert.equal(calls.length, 0, 'an agent awaiting a human must not receive an automated wake')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('agent waiting_for_human: automated wake suppressed')
      ),
      'waiting_for_human suppression must record source-marked skipped evidence'
    )
  } finally {
    await db.close()
  }
})

test('idle wake batch is a no-op for a paused workspace', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-idle-paused'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard idle paused', paths: ['/tmp/ws-wig-idle-paused'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-ip', win: 0, pane: 1 })
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Idle ready task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    await service.setWorkspaceStatusAsync(wsId, 'paused')
    calls.length = 0

    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    assert.equal(calls.length, 0, 'paused workspace idle scan must not inject any wake')
    void dev
  } finally {
    await db.close()
  }
})

test('idle wake batch skips an agent that is waiting_for_human', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-idle-waiting'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard idle waiting', paths: ['/tmp/ws-wig-idle-waiting'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-iw', win: 0, pane: 1 })
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Idle ready task waiting',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    service.updateAgentInstance({ agentId: dev.id, metadata: { activityState: 'waiting_for_human', waitingForHumanReason: 'Pending approval' } })
    calls.length = 0

    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    assert.equal(calls.length, 0, 'a waiting_for_human agent must not be woken by the idle scan')
  } finally {
    await db.close()
  }
})

test('active workspace still wakes the assigned agent and records source metadata', async () => {
  const { db, service, calls, deliveryWaits } = await newService()
  try {
    const wsId = 'ws-wig-active'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard active', paths: ['/tmp/ws-wig-active'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-a', win: 0, pane: 3 })
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Active assigned task')
    await tick()

    const paste = calls.filter((c) => c[0] === 'paste-buffer')
    assert.equal(paste.length, 1, 'exactly one wake paste is injected for a live, active, idle agent')
    assert.deepEqual(deliveryWaits, [200, 400], 'simulated delivery still requests both production settle stages')

    // AC1: the terminal payload must be visibly runtime-originated, never a bare `c`
    // that is indistinguishable from operator-typed input.
    const setBuffer = calls.find((c) => c[0] === 'set-buffer')
    assert.ok(setBuffer, 'wake injects via set-buffer + paste-buffer')
    const payload = setBuffer![4]
    assert.notEqual(payload, 'c', 'automated wake payload must not be a bare operator-looking `c`')
    assert.equal(payload, AUTOMATED_WAKE_PROMPT, 'automated wake uses the bounded runtime check-in trigger')
    assert.match(payload, /^codorq-wake:/, 'payload starts with documented codorq-wake: prefix for agent interpretation')

    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake sent') &&
        row.message.includes('Active assigned task')
      ),
      'a real wake records source-marked sent evidence (runtime-originated, not operator input)'
    )
    const promptEvidence = service.listChannelHistory('sess-dev', 50)
    assert.ok(
      promptEvidence.some((row) =>
        row.metadata?.kind === 'control_plane_prompt' && row.metadata?.agentId === dev.id
      ),
      'injected prompt carries control_plane_prompt source metadata so it is distinguishable from operator input'
    )
  } finally {
    await db.close()
  }
})

test('a busy Claude lead with no active task row receives no terminal wake', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-quiet-claude-turn-'))
  const activityDir = join(dataDir, 'turn-activity')
  const paneId = namespacedPaneId(1)
  mkdirSync(activityDir, { recursive: true })
  const markerPath = join(activityDir, `pane-${paneId}.json`)
  writeFileSync(markerPath, JSON.stringify({
    schemaVersion: 1,
    paneId,
    sessionId: 'sess-lead',
    state: 'active',
    startedAt: new Date().toISOString()
  }))
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'capture-pane') return { status: 0, stdout: '⏺ Ready\n❯ \n  [Opus 5.5 · ~/work]\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner, dataDir })
  try {
    const wsId = 'ws-wig-quiet-claude-lead'
    service.upsertWorkspace({ id: wsId, title: 'Quiet Claude lead turn', paths: [`/tmp/${wsId}`] })
    const lead = await registerBoundAgent(service, wsId, 'sess-lead', { name: 'tns-codorq-wig-quiet-lead', win: 0, pane: 1 }, ['lead'])
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    calls.length = 0

    assert.equal(await (service as any).readAgentActiveExecutionAsync(wsId, lead.id), null)
    const result = await (service as any).sendWakeToBindingAsync({
      workspaceId: wsId,
      agent: await service.getAgentInstanceByIdAsync(lead.id),
      binding: { ...(await service.listTerminalBindings(wsId)).find((entry) => entry.agentId === lead.id)!, tmuxPaneId: paneId },
      target: 'tns-codorq-wig-quiet-lead:0.1',
      taskId: 'workspace-event',
      title: 'Lead channel attention',
      reason: 'channel_attention_lead_topic'
    })

    assert.deepEqual(result, { ok: false, reason: 'target_busy_agent_work_visible' })
    assert.equal(calls.some((call) => call[0] === 'paste-buffer' || call[0] === 'set-buffer'), false)
    assert.equal(calls.some((call) => call[0] === 'send-keys' && call.includes('Enter')), false)
    assert.ok(schedulerRows(service, wsId).some((row) =>
      typeof row.message === 'string' && row.message.includes('target_busy_agent_work_visible')
    ))
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the final wake guard sees a Claude turn that starts after the first idle snapshot', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-claude-turn-race-'))
  const activityDir = join(dataDir, 'turn-activity')
  const paneId = namespacedPaneId(1)
  mkdirSync(activityDir, { recursive: true })
  const markerPath = join(activityDir, `pane-${paneId}.json`)
  let captureCount = 0
  let processProbeCount = 0
  let dispatchArmed = false
  let markerWrittenDuringFinalBusyCapture = false
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      processProbeCount++
      return { status: 0, stdout: 'claude\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      captureCount++
      // The preflight's initial busy snapshot is idle. The hook marks the new Claude turn while
      // the final busy probe captures the pane, after the final family process probe. The lease
      // must be observed even though the captured Claude UI is still quiet.
      const priorCall = calls.at(-2)
      if (
        !markerWrittenDuringFinalBusyCapture &&
        dispatchArmed &&
        processProbeCount >= 2 &&
        priorCall?.[0] === 'display-message' &&
        priorCall.includes('#{pane_current_command}')
      ) {
        markerWrittenDuringFinalBusyCapture = true
        writeFileSync(markerPath, JSON.stringify({
          schemaVersion: 1,
          paneId,
          sessionId: 'sess-race',
          state: 'active',
          startedAt: new Date().toISOString()
        }))
      }
      return { status: 0, stdout: '⏺ Ready\n❯ \n  [Opus 5.5 · ~/work]\n', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner, dataDir })
  try {
    const wsId = 'ws-wig-claude-turn-race'
    service.upsertWorkspace({ id: wsId, title: 'Claude turn starts during wake preflight', paths: [`/tmp/${wsId}`] })
    const lead = await registerBoundAgent(service, wsId, 'sess-race', { name: 'tns-codorq-wig-claude-race', win: 0, pane: 1 }, ['lead'])
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    calls.length = 0
    captureCount = 0
    processProbeCount = 0
    dispatchArmed = true

    const result = await (service as any).sendWakeToBindingAsync({
      workspaceId: wsId,
      agent: await service.getAgentInstanceByIdAsync(lead.id),
      binding: { ...(await service.listTerminalBindings(wsId)).find((entry) => entry.agentId === lead.id)!, tmuxPaneId: paneId },
      target: 'tns-codorq-wig-claude-race:0.1',
      taskId: 'workspace-event',
      title: 'Lead channel attention',
      reason: 'channel_attention_lead_topic'
    })

    assert.equal(processProbeCount >= 2, true, 'the preflight and final process probes run before injection')
    assert.equal(markerWrittenDuringFinalBusyCapture, true, 'the active lease arrives during the final busy-pane capture')
    assert.deepEqual(result, { ok: false, reason: 'target_busy_agent_work_visible' })
    assert.equal(calls.some((call) => call[0] === 'paste-buffer' || call[0] === 'set-buffer'), false)
    assert.equal(calls.some((call) => call[0] === 'send-keys' && call.includes('Enter')), false)
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('final wake guard refuses a pane that returns to its shell during dispatch', async () => {
  const calls: string[][] = []
  let processProbeCount = 0
  let dispatchArmed = false
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      processProbeCount++
      const returnedToShell = dispatchArmed && processProbeCount >= 2
      // A shell foreground alone can still have a live provider child. Model the provider's
      // departure in the declared process tree too, at the actual final pre-write probe.
      if (returnedToShell) providers.get(service)?.configure(namespacedPaneId(1), { family: 'zsh' })
      return { status: 0, stdout: returnedToShell ? 'zsh\n' : 'claude\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') return { status: 0, stdout: 'agent ready\n› \n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-wig-final-shell'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard final shell', paths: ['/tmp/ws-wig-final-shell'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-final-shell', win: 0, pane: 1 })
    calls.length = 0
    processProbeCount = 0
    dispatchArmed = true

    createReadyAssignedTask(service, wsId, dev.id, 'Final shell transition task')
    await tick()

    assert.ok(processProbeCount >= 2, 'the expected agent process is checked again at the injection boundary')
    assert.equal(calls.filter((call) => call[0] === 'set-buffer').length, 0)
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0)
    assert.equal((service as any).pendingAcks.size, 0, 'a refused delivery releases its ack reservation')
    assert.equal((service as any).pendingWakeTargets.size, 0, 'a refused delivery releases its target reservation')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.includes('dead_session')
      ),
      'shell return is recorded durably as dead_session'
    )
  } finally {
    await db.close()
  }
})

test('three scheduler cycles after a clean exit inject no prompts', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-clean-exit-cycles'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard clean exit', paths: ['/tmp/ws-wig-clean-exit-cycles'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-clean-exit', win: 0, pane: 1 })

    createReadyAssignedTask(service, wsId, dev.id, 'Clean exit scheduler task')
    await tick()
    await service.unregisterAgentInstanceAsync(dev.id, 'exit')
    calls.length = 0

    for (let cycle = 0; cycle < 3; cycle++) {
      await (service as any).runIdleWakeTick()
    }
    await tick()

    const exited = await (service as any).getAgentInstanceByIdAsync(dev.id)
    assert.equal(exited?.status, 'expired')
    assert.equal(exited?.exitReason, 'exit')
    assert.equal(calls.some((call) => call[0] === 'set-buffer'), false)
    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false)
  } finally {
    await db.close()
  }
})

test('final wake guard preserves operator input typed during dispatch', async () => {
  const calls: string[][] = []
  let injectionBoundaryReached = false
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'list-panes') {
      const paneId = namespacedPaneId(1)
      const row = args.includes('#{window_index}')
        ? `${paneId}\t0\t1\t${process.pid}\t0\ttns-codorq-wig-final-input\n`
        : `${paneId}\ttns-codorq-wig-final-input\t0\t1\t\t\tclaude\t${process.pid}\t0\n`
      return { status: 0, stdout: row, stderr: '' }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude\n', stderr: '' }
    if (args[0] === 'capture-pane') {
      return {
        status: 0,
        stdout: injectionBoundaryReached
          ? 'agent ready\n› exit\n  claude-sonnet · ~/work\n'
          : 'agent ready\n› \n  claude-sonnet · ~/work\n',
        stderr: ''
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({
    tmuxRunner: runner,
    processLister: () => [{ pid: process.pid, ppid: process.ppid, command: 'claude' }],
    processStartTimeReader: () => new Date().toISOString()
  })
  try {
    const wsId = 'ws-wig-final-input'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard final input', paths: ['/tmp/ws-wig-final-input'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-final-input', win: 0, pane: 1 })
    calls.length = 0
    injectionBoundaryReached = false

    // The pane-binding conflict lookup is an awaited dispatch fence immediately before the
    // final live-session, composer, and input checks. Simulate the operator typing while that
    // asynchronous lookup is in flight, so the final guard must observe it before any write.
    const resolvePaneBindingConflict = (service as any).resolvePaneBindingConflictAsync.bind(service)
    ;(service as any).resolvePaneBindingConflictAsync = async (...args: any[]) => {
      const conflict = await resolvePaneBindingConflict(...args)
      injectionBoundaryReached = true
      return conflict
    }

    createReadyAssignedTask(service, wsId, dev.id, 'Final operator input task')
    await tick()

    assert.equal(injectionBoundaryReached, true, 'operator input appears only after the asynchronous dispatch checks')
    assert.equal(calls.filter((call) => call[0] === 'set-buffer').length, 0)
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0)
    assert.equal((service as any).pendingAcks.size, 0, 'protected input does not leave a false delivered reservation')
    assert.equal((service as any).pendingWakeTargets.size, 0, 'protected input remains eligible for a later safe retry')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.includes('user_input_present(final=user_input)')
      ),
      'last-moment input refusal is recorded durably'
    )
  } finally {
    await db.close()
  }
})

test('assigned-agent wake is deduped when an automated wake is already queued in the pane', async () => {
  const queuedWakePane = [
    '• Working (9s · esc to interrupt)',
    '',
    '• Messages to be submitted after next tool call (press esc to interrupt and send immediately)',
    '  ↳ codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work',
    '  ↳ codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work',
    '',
    '› ',
    ''
  ].join('\n')
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'capture-pane') return { status: 0, stdout: queuedWakePane, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-wig-queued-auto-wake'
    service.upsertWorkspace({ id: wsId, title: 'Queued automated wake', paths: ['/tmp/ws-wig-queued-auto-wake'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-qaw', win: 0, pane: 3 })
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Queued wake assigned task')
    await tick()

    assert.equal(calls.some((c) => c[0] === 'paste-buffer'), false, 'existing queued codorq-wake suppresses another paste')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake deduped') &&
        row.message.includes('target_pending_automated_wake_prompt')
      ),
      'queued automated wake dedupe is recorded for diagnosis'
    )
  } finally {
    await db.close()
  }
})

test('an already-answered wake line still on screen does not veto a later wake', async () => {
  // The agent answered the earlier wake and moved on to "Explain this codebase" — the old
  // codorq-wake: lines are stale transcript, not a pending prompt. A bare scan of the last 80
  // lines used to treat any rendered "codorq-wake:" text as permanently pending, vetoing every
  // later wake to this pane forever. The current input line and the queued-messages marker are
  // the only legitimate pending evidence; neither is present here, so the wake must be delivered.
  const answeredWakePane = [
    `› ${VERBOSE_AUTOMATED_WAKE_PROMPT}`,
    '',
    `› ${VERBOSE_AUTOMATED_WAKE_PROMPT}`,
    '',
    'Codorq runtime check-in complete.'
  ].join('\n')
  const calls: string[][] = []
  const runner = recordingWakeRunner(calls, answeredWakePane)
  const { db, service } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-wig-answered-auto-wake'
    service.upsertWorkspace({ id: wsId, title: 'Answered automated wake', paths: ['/tmp/ws-wig-answered-auto-wake'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-aaw', win: 0, pane: 3 })
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Answered wake assigned task')
    await tick()

    assert.equal(calls.some((c) => c[0] === 'paste-buffer'), true, 'a stale answered wake line must not suppress the next wake')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake sent') &&
        row.message.includes('Answered wake assigned task')
      ),
      'the delivered wake is recorded, not deduped'
    )
  } finally {
    await db.close()
  }
})

test('assigned-agent wake is deduped when an unsubmitted wake still sits in the input box', async () => {
  const pendingInputPane = [
    '• Working (2m · esc to interrupt)',
    '',
    `› ${VERBOSE_AUTOMATED_WAKE_PROMPT}`,
    ''
  ].join('\n')
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'capture-pane') return { status: 0, stdout: pendingInputPane, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-wig-unsubmitted-auto-wake'
    service.upsertWorkspace({ id: wsId, title: 'Unsubmitted automated wake', paths: ['/tmp/ws-wig-unsubmitted-auto-wake'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-usw', win: 0, pane: 3 })
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Unsubmitted wake assigned task')
    await tick()

    assert.equal(calls.some((c) => c[0] === 'paste-buffer'), false, 'a still-unsubmitted wake in the input box suppresses another paste')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake deduped') &&
        row.message.includes('target_pending_automated_wake_prompt')
      ),
      'genuinely pending wake dedupe is recorded for diagnosis'
    )
  } finally {
    await db.close()
  }
})

test('a pending wake with only a retired prior attempt is escalated without pressing Enter', async () => {
  const pendingInputPane = `• Working (2m · esc to interrupt)\n\n› ${VERBOSE_AUTOMATED_WAKE_PROMPT}\n`
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'list-panes') return { status: 0,
      stdout: `${namespacedPaneId(4)}\ttns-codorq-wig-rpw\t0\t4\t\t\tclaude\t${process.pid}\t0\n`, stderr: '' }
    if (args[0] === 'capture-pane') return { status: 0, stdout: pendingInputPane, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner,
    processLister: () => [{ pid: process.pid, ppid: process.ppid, command: 'claude' }],
    processStartTimeReader: () => new Date().toISOString() })
  try {
    const wsId = 'ws-wig-retired-pending-wake'
    service.upsertWorkspace({ id: wsId, title: 'Retired pending wake', paths: ['/tmp/ws-wig-retired-pending-wake'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-rpw', { name: 'tns-codorq-wig-rpw', win: 0, pane: 4 })
    const binding = (await service.listTerminalBindings(wsId)).find((entry) => entry.agentId === dev.id)!
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'In-progress task with retired wake',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'],
        wakeSubmission: { state: 'inserted', fingerprint: `${binding.id.length}:${binding.id}::1:c`, agentId: dev.id,
          bindingId: binding.id, prompt: 'c', target: 'tns-codorq-wig-rpw:0.4', insertedAt: backdatedIso(60_000), retiredAt: backdatedIso(50_000) } }
    })
    calls.length = 0

    const result = await (service as any).sendWakeToBindingAsync({
      workspaceId: wsId, agent: dev, binding, target: 'tns-codorq-wig-rpw:0.4', taskId: task.id,
      title: task.title, reason: 'operator_directive', requireExecutableWork: false
    })
    const repeated = await (service as any).sendWakeToBindingAsync({
      workspaceId: wsId, agent: dev, binding, target: 'tns-codorq-wig-rpw:0.4', taskId: task.id,
      title: task.title, reason: 'operator_directive', requireExecutableWork: false
    })

    assert.deepEqual(result, { ok: false, reason: 'target_pending_automated_wake_prompt' })
    assert.deepEqual(repeated, result)
    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false)
    assert.equal(calls.some((call) => call[0] === 'send-keys' && (call.includes('Enter') || call.includes('C-m'))), false)
    const leadEscalations = service.listChannelHistory(`workspace/${wsId}/lead`, 20).filter((row) =>
      typeof row.message === 'string' && row.message.includes('no fresh runtime-owned submission attempt proves who placed it') &&
      row.message.includes('Inspect the exact binding/session and composer'))
    assert.equal(leadEscalations.length, 1, 'repeated detection coalesces to one actionable lead notice')
    const after = (await service.getTaskByIdAsync(task.id))!.metadata
    assert.equal((after?.wakeSubmission as any)?.retiredAt !== undefined, true, 'the retired attempt remains ineligible')
    assert.equal((after?.wakePendingComposerEscalation as any)?.reason, 'target_pending_automated_wake_prompt_owner_unverified')
  } finally {
    await db.close()
  }
})

test('taskless pending runtime wakes get one durable actionable lead escalation', async () => {
  const pendingInputPane = `• Working (2m · esc to interrupt)\n\n› ${VERBOSE_AUTOMATED_WAKE_PROMPT}\n`
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'list-panes') return { status: 0,
      stdout: `${namespacedPaneId(9)}\ttns-codorq-wig-tl\t0\t9\t\t\tclaude\t${process.pid}\t0\n`, stderr: '' }
    if (args[0] === 'capture-pane') return { status: 0, stdout: pendingInputPane, stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner,
    processLister: () => [{ pid: process.pid, ppid: process.ppid, command: 'claude' }],
    processStartTimeReader: () => new Date().toISOString() })
  try {
    const wsId = 'ws-wig-taskless-pending-wake'
    service.upsertWorkspace({ id: wsId, title: 'Taskless pending wake', paths: ['/tmp/ws-wig-taskless-pending-wake'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-taskless', { name: 'tns-codorq-wig-tl', win: 0, pane: 9 })
    const binding = (await service.listTerminalBindings(wsId)).find((entry) => entry.agentId === dev.id)!
    const input = {
      workspaceId: wsId, agent: dev, binding, target: 'tns-codorq-wig-tl:0.9', taskId: 'workspace-event',
      title: 'Generic workspace event', reason: 'operator_directive', requireExecutableWork: false,
      prompt: VERBOSE_AUTOMATED_WAKE_PROMPT
    }
    const first = await (service as any).sendWakeToBindingAsync(input)
    const repeated = await (service as any).sendWakeToBindingAsync(input)

    assert.deepEqual(first, { ok: false, reason: 'target_pending_automated_wake_prompt' })
    assert.deepEqual(repeated, first)
    assert.equal(service.listChannelHistory(`workspace/${wsId}/lead`, 20).filter((row) =>
      typeof row.message === 'string' && row.message.includes('no fresh runtime-owned submission attempt proves who placed it')).length, 1)
    assert.equal(((await service.getAgentInstanceByIdAsync(dev.id))?.metadata?.wakePendingComposerEscalation as any)?.reason,
      'target_pending_automated_wake_prompt_owner_unverified')
  } finally {
    await db.close()
  }
})

async function checkTasklessPartialDelivery(ownershipConfirmed: boolean) {
  const events: Array<{ event: string; data: Record<string, unknown> }> = []
  const calls: string[][] = []
  let inserted = false
  let firstReadAfterPaste = false
  let allowSubmit = false
  let submitCount = 0
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'list-panes') return { status: 0,
      stdout: `${namespacedPaneId(10)}\ttns-codorq-wig-tlr\t0\t10\t\t\tclaude\t${process.pid}\t0\n`, stderr: '' }
    if (args[0] === 'paste-buffer') {
      inserted = true
      firstReadAfterPaste = true
    }
    if (args[0] === 'send-keys' && (args.includes('Enter') || args.includes('C-m'))) {
      submitCount++
      if (allowSubmit) inserted = false
    }
    if (args[0] === 'capture-pane') {
      const transcript = !inserted && submitCount > 0 ? `> ${AUTOMATED_WAKE_PROMPT}\n✻ Working…`
        : firstReadAfterPaste ? '✻ Working…' : undefined
      firstReadAfterPaste = false
      return { status: 0, stdout: claudeComposer(inserted ? AUTOMATED_WAKE_PROMPT : '', transcript), stderr: '' }
    }
    return { status: 0, stdout: args.includes('#{pane_in_mode}') ? '0' : '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner })
  ;(service as any).logSchedulerDiagnostic = (_level: string, event: string, data: Record<string, unknown>) => events.push({ event, data })
  try {
    const wsId = 'ws-wig-taskless-partial-delivery'
    service.upsertWorkspace({ id: wsId, title: 'Taskless partial delivery', paths: ['/tmp/ws-wig-taskless-partial-delivery'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-taskless-partial', { name: 'tns-codorq-wig-tlr', win: 0, pane: 10 }, ['lead'])
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: dev.id, actorAgentId: dev.id, trigger: 'manual', leadState: 'locked' })
    const binding = (await service.listTerminalBindings(wsId)).find((entry) => entry.agentId === dev.id)!
    const input = {
      workspaceId: wsId, agent: dev, binding, target: 'tns-codorq-wig-tlr:0.10', taskId: 'workspace-event',
      title: 'Generic workspace event', reason: 'operator_directive', requireExecutableWork: false,
      prompt: AUTOMATED_WAKE_PROMPT,
      routineLeadFingerprint: 'taskless-partial-state-v1'
    }
    if (!ownershipConfirmed) (service as any).confirmCurrentWakeComposerAsync = async () => false
    const first = await (service as any).sendWakeToBindingAsync(input)
    assert.deepEqual(first, { ok: false, reason: 'target_busy_before_submit' })
    assert.equal(submitCount, 0, 'the first paste was proved before a busy turn vetoed Enter')
    const current = await service.getAgentInstanceByIdAsync(dev.id)
    const record = current?.metadata?.wakeSubmission as any
    if (!ownershipConfirmed) {
      assert.equal(record, undefined)
      assert.deepEqual(events.find(row => row.event === 'wake-partial-insertion-outcome')?.data, {
        workspaceId: wsId, agentId: dev.id, submissionAttemptId: null,
        insertionWasConfirmed: true, ownershipConfirmed: false, insertionRecord: 'not_attempted'
      })
      calls.length = 0
      assert.deepEqual(await (service as any).sendWakeToBindingAsync(input), {
        ok: false, reason: 'routine_lead_wake_unprocessed'
      })
      assert.deepEqual(calls.filter(call => ['paste-buffer', 'send-keys'].includes(call[0])), [])
      return
    }
    assert.equal(record?.state, 'inserted')
    assert.equal(record?.sessionId, binding.sessionId)
    assert.equal(record?.bindingId, binding.id)
    assert.deepEqual(events.find(row => row.event === 'wake-partial-insertion-outcome')?.data, {
      workspaceId: wsId, agentId: dev.id, submissionAttemptId: record.submissionAttemptId,
      insertionWasConfirmed: true, ownershipConfirmed: true, insertionRecord: 'persisted'
    })

    const ackWindowRetry = await (service as any).sendWakeToBindingAsync({
      ...input, agent: await service.getAgentInstanceByIdAsync(dev.id)
    })
    assert.deepEqual(ackWindowRetry, { ok: false, reason: 'wake_submission_ack_window_open' })
    assert.equal((db.raw().prepare('SELECT state FROM lead_wake_cadence').get() as any).state, 'pending',
      'deferring recovery during the acknowledgement window preserves the pre-existing pending slot')

    const agedInsertionTime = backdatedIso(wakeSubmission.WAKE_ACK_WINDOW_MS + 1000)
    await service.updateAgentInstanceAsync({ agentId: dev.id, canonicalizeIdentityLabels: false,
      metadata: { wakeSubmission: { ...record, insertedAt: agedInsertionTime } } })
    db.raw().prepare('UPDATE lead_wake_cadence SET delivery_started_at = ? WHERE agent_id = ?')
      .run(Date.parse(agedInsertionTime) - 1, dev.id)
    ;(service as any).insertedUnsubmittedWakes.clear()
    allowSubmit = true
    const entersBeforeRecovery = submitCount
    const wrongBinding = await (service as any).sendWakeToBindingAsync({
      ...input, binding: { ...binding, id: 'rotated-binding' }, agent: await service.getAgentInstanceByIdAsync(dev.id)
    })
    assert.deepEqual(wrongBinding, { ok: false, reason: 'routine_lead_wake_unprocessed' },
      'a changed binding cannot borrow the pending slot')
    assert.equal(submitCount, entersBeforeRecovery, 'a changed binding cannot submit')
    assert.deepEqual(events.filter(row => row.event === 'wake-pending-cadence-outcome').at(-1)?.data, {
      workspaceId: wsId, agentId: dev.id, refusal: 'existing_pending',
      firstRefusal: 'binding_changed', submissionAttemptId: record.submissionAttemptId
    })
    const terminalWrites = () => calls.filter(call => ['paste-buffer', 'send-keys'].includes(call[0])).length
    const writesBeforeRawCheckIn = terminalWrites()
    const rawCheckIn = await (service as any).sendWakeToBindingAsync({
      ...input, prompt: 'c', agent: await service.getAgentInstanceByIdAsync(dev.id)
    })
    assert.deepEqual(rawCheckIn, { ok: false, reason: 'routine_lead_wake_unprocessed' })
    assert.equal(terminalWrites(), writesBeforeRawCheckIn, 'a bare c cannot reuse the pending runtime attempt')
    assert.deepEqual(events.filter(row => row.event === 'wake-pending-cadence-outcome').at(-1)?.data, {
      workspaceId: wsId, agentId: dev.id, refusal: 'existing_pending',
      firstRefusal: 'prompt_changed', submissionAttemptId: record.submissionAttemptId
    })

    const recovered = await (service as any).sendWakeToBindingAsync({
      ...input, prompt: 'codorq-wake: directed runtime prompt (not operator-typed) — c',
      routineLeadFingerprint: 'taskless-partial-state-after-graph-change',
      agent: await service.getAgentInstanceByIdAsync(dev.id)
    })

    assert.deepEqual(recovered, { ok: true })
    assert.deepEqual(events.filter(row => row.event === 'wake-pending-cadence-outcome').at(-1)?.data, {
      workspaceId: wsId, agentId: dev.id, refusal: 'existing_pending',
      firstRefusal: null, submissionAttemptId: record.submissionAttemptId
    })
    assert.deepEqual(events.filter(row => row.event === 'wake-inserted-recovery-outcome').map(row => row.data), [
      'ack_window_open', 'submit_attempted', 'verified'
    ].map(outcome => ({ workspaceId: wsId, agentId: dev.id, submissionAttemptId: record.submissionAttemptId, outcome })))
    assert.equal(submitCount - entersBeforeRecovery, 1, 'durable redrive permits only one submit-only Enter after the ack window')
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1, 'recovery never pastes a duplicate wake')
    assert.equal(((await service.getAgentInstanceByIdAsync(dev.id))?.metadata?.wakeSubmission as any)?.state, 'verified')
    const laterTick = await (service as any).sendWakeToBindingAsync({
      ...input, routineLeadFingerprint: 'another-current-graph', agent: await service.getAgentInstanceByIdAsync(dev.id)
    })
    assert.deepEqual(laterTick, { ok: false, reason: 'routine_lead_wake_unprocessed' })
    assert.equal(submitCount - entersBeforeRecovery, 1, 'graph changes cannot submit the attempt more than once')
  } finally {
    await db.close()
  }
}

test('taskless partial delivery is recovered from durable agent metadata after the ack window',
  () => checkTasklessPartialDelivery(true))

test('taskless partial delivery without composer ownership cannot recover or send another wake',
  () => checkTasklessPartialDelivery(false))

test('assigned-agent wake records prompt_unsubmitted instead of sent when submit remains pending', async () => {
  const pending = claudeComposer(AUTOMATED_WAKE_PROMPT)
  const calls: string[][] = []
  let promptInjected = false
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'list-panes') return { status: 0,
      stdout: `${namespacedPaneId(3)}\ttns-codorq-wig-pu\t0\t3\t\t\tclaude\t${process.pid}\t0\n`, stderr: '' }
    if (args[0] === 'paste-buffer') promptInjected = true
    if (args[0] === 'capture-pane') {
      return {
        status: 0,
        stdout: promptInjected ? pending : claudeComposer(''),
        stderr: ''
      }
    }
    return { status: 0, stdout: args.includes('#{pane_in_mode}') ? '0' : '', stderr: '' }
  }
  const { db, service, deliveryWaits } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-wig-prompt-unsubmitted'
    service.upsertWorkspace({ id: wsId, title: 'Wake prompt unsubmitted', paths: ['/tmp/ws-wig-prompt-unsubmitted'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-pu', win: 0, pane: 3 })

    const task = createReadyAssignedTask(service, wsId, dev.id, 'Prompt unsubmitted assigned task')
    await tick()

    assert.ok(deliveryWaits.includes(1200), 'pending delivery allows a delayed read-only verification')

    const rows = schedulerRows(service, wsId)
    assert.equal(
      rows.some((row) => typeof row.message === 'string' && row.message.includes('Scheduler wake sent')),
      false,
      'unsubmitted prompt must not be reported as a sent wake'
    )
    assert.ok(
      rows.some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('prompt_unsubmitted')
      ),
      'unsubmitted prompt records a prompt_unsubmitted scheduler reason'
    )

    const promptEvidence = service.listChannelHistory('sess-dev', 50)
    assert.ok(
      promptEvidence.some((row) =>
        row.metadata?.kind === 'control_plane_prompt_delivery_failed' &&
        row.metadata?.reason === 'prompt_unsubmitted' &&
        metadataView(row).diagnostic?.reason === 'prompt_still_pending_after_enter_retry'
      ),
      'delivery failure event preserves the low-level pending-submit diagnostic'
    )
    assert.deepEqual(calls.filter(c => c[0] === 'send-keys').map(c => c.at(-1)), ['C-m'],
      'the ambiguous first Enter never grants another key')
    assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.wakeSubmission, undefined,
      'an attempted Enter cannot create a fresh Enter-only recovery receipt')
  } finally {
    await db.close()
  }
})

test('assigned-not-claimed lapsed assignee gets rebind-probe wake before unassignment', async () => {
  const calls: string[][] = []
  const record = recordingWakeRunner(calls)
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'list-panes' && args.includes('-a')) {
      return { status: 0, stdout: '%9\ttns-codorq-wig-rp\t0\t9\ttns-\t/tmp/ws-wig-rebind-probe', stderr: '' }
    }
    return record(args)
  }
  const { db, service } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-wig-rebind-probe'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard rebind probe', paths: ['/tmp/ws-wig-rebind-probe'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-rp', { name: 'tns-codorq-wig-rp', win: 0, pane: 9 })
    const past = new Date(Date.now() - 10_000).toISOString()
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lapsed assigned task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        assignedClaim: {
          agentId: dev.id,
          observedAt: past,
          deadlineAt: past,
          retries: 0,
          lastActionAt: null,
          state: 'tracking'
        }
      }
    })
    service['db'].prepare("UPDATE agent_instances SET status = 'transport_dead' WHERE id = ?").run(dev.id)
    service['db'].prepare("UPDATE terminal_bindings SET status = 'transport_dead' WHERE agent_id = ?").run(dev.id)
    calls.length = 0

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    assert.equal(
      calls.filter((call) => call[0] === 'paste-buffer').length,
      1,
      'lapsed-but-pane-known assignee receives a rebind-probe wake before unassignment'
    )
    const after = await service.getTaskByIdAsync(task.id)
    assert.equal(after?.metadata?.assignedAgentId, dev.id, 'rebind probe preserves the assignment pin')
    assert.equal((after?.metadata?.assignedNotClaimed as any)?.action, 'rebind_probe_wake')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake sent') &&
        row.message.includes('assigned_rebind_probe')
      ),
      'probe wake records durable scheduler evidence'
    )
  } finally {
    await db.close()
  }
})

// Task 9852b5e9: the probe above failed only because the default data dir was the operator's real
// one, where a live Claude pane %9 held an active turn lease. A lease for the probed pane must still
// refuse the probe, so the busy guard is unchanged; it is just no longer read from the host.
test('a lapsed assignee whose pane holds an active Claude turn lease gets no rebind-probe paste', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-wig-rebind-lease-'))
  mkdirSync(join(dataDir, 'turn-activity'), { recursive: true })
  const paneId = namespacedPaneId(9)
  writeFileSync(join(dataDir, 'turn-activity', `pane-${paneId}.json`), JSON.stringify({ schemaVersion: 1, paneId, sessionId: 'sess-dev-rpl', state: 'active', startedAt: new Date().toISOString() }))
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'list-panes' && args.includes('-a')) {
      return { status: 0, stdout: `${paneId}\ttns-codorq-wig-rpl\t0\t9\ttns-\t/tmp/ws-wig-rebind-lease`, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner, dataDir })
  try {
    const wsId = 'ws-wig-rebind-lease'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard rebind lease', paths: ['/tmp/ws-wig-rebind-lease'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-rpl', { name: 'tns-codorq-wig-rpl', win: 0, pane: 9 })
    const past = new Date(Date.now() - 10_000).toISOString()
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lapsed assigned task during a live turn',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'],
        assignedClaim: { agentId: dev.id, observedAt: past, deadlineAt: past, retries: 0, lastActionAt: null, state: 'tracking' }
      }
    })
    service['db'].prepare("UPDATE agent_instances SET status = 'transport_dead' WHERE id = ?").run(dev.id)
    service['db'].prepare("UPDATE terminal_bindings SET status = 'transport_dead' WHERE agent_id = ?").run(dev.id)
    calls.length = 0

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0, 'a live turn on the probed pane still refuses the paste')
    assert.ok(schedulerRows(service, wsId).some((row) =>
      typeof row.message === 'string' && row.message.includes('target_busy_agent_work_visible')
    ), 'the refusal names the busy pane')
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('skipped directed wake leaves redelivery marker consumed on session_start recovery', async () => {
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'display-message') return { status: 1, stdout: '', stderr: 'no pane' }
    if (args[0] === 'list-panes' && args.includes('-a')) return { status: 0, stdout: '', stderr: '' }
    if (args[0] === 'capture-pane') return { status: 0, stdout: '', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-wig-redelivery'
    service.upsertWorkspace({ id: wsId, title: 'Wake redelivery', paths: ['/tmp/ws-wig-redelivery'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-rd', { name: 'tns-codorq-wig-rd', win: 0, pane: 10 })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Redelivery assigned task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const assignedMetadata = { ...(task.metadata || {}), assignedAgentId: dev.id }
    service['db'].prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(assignedMetadata), task.id)
    service['db'].prepare("UPDATE agent_instances SET status = 'transport_dead' WHERE id = ?").run(dev.id)
    service['db'].prepare("UPDATE terminal_bindings SET status = 'stale', tmux_session_name = NULL WHERE agent_id = ?").run(dev.id)
    calls.length = 0
    await (service as any).maybeWakeAssignedAgentForTaskAsync(
      { ...task, metadata: assignedMetadata },
      'task_updated'
    )
    await tick()

    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false, 'unreachable stale binding is not pasted into')
    const marked = await service.getTaskByIdAsync(task.id)
    assert.equal((marked?.metadata?.directedWakeRedelivery as any)?.state, 'pending')
    assert.equal((marked?.metadata?.directedWakeRedelivery as any)?.agentId, dev.id)

    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: dev.id,
      sessionId: 'sess-dev-rd-recovered',
      tmuxSessionName: 'tns-codorq-wig-rd',
      primaryWindowIndex: 0,
      primaryPaneId: '%900010'
    })

    const consumed = await service.getTaskByIdAsync(task.id)
    assert.equal(consumed?.metadata?.directedWakeRedelivery, undefined)
    assert.equal((consumed?.metadata?.directedWakeRedeliveryLast as any)?.state, 'consumed')
    assert.equal((consumed?.metadata?.directedWakeRedeliveryLast as any)?.consumedBy, 'session_start')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('directed_wake_redelivery consumed by session_start')
      ),
      'redelivery consumption is durable scheduler evidence'
    )
  } finally {
    await db.close()
  }
})

test('channel attention wakes a directly targeted bound agent with a bounded prompt', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-channel-direct'
    service.upsertWorkspace({ id: wsId, title: 'Channel direct wake', paths: ['/tmp/ws-wig-channel-direct'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-cd', win: 0, pane: 1 })
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      sender: 'lead',
      message: `large body ${'x'.repeat(1000)}`,
      timestamp: new Date().toISOString(),
      metadata: { type: 'instruction', kind: 'handoff', taskId: 'task-direct' }
    })

    const paste = calls.filter((c) => c[0] === 'paste-buffer')
    assert.equal(paste.length, 1, 'direct channel attention wakes the bound agent')
    const setBuffer = calls.find((c) => c[0] === 'set-buffer')
    assert.ok(setBuffer, 'wake injects a prompt via set-buffer')
    const payload = setBuffer![4]
    assert.equal(payload, AUTOMATED_WAKE_PROMPT, 'channel attention wake uses the bounded runtime check-in trigger')
    assert.doesNotMatch(payload, /x{20}/, 'wake prompt must not paste large channel content')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake sent') &&
        row.message.includes('Channel attention: workspace/ws-wig-channel-direct/agent/')
      ),
      'direct channel wake records a scheduler audit event'
    )
  } finally {
    await db.close()
  }
})

test('channel attention wakes role and lead targets', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-channel-role-lead'
    service.upsertWorkspace({ id: wsId, title: 'Channel role lead wake', paths: ['/tmp/ws-wig-channel-role-lead'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-crl', win: 0, pane: 2 }, ['dev'])
    const lead = await registerBoundAgent(service, wsId, 'sess-lead', { name: 'tns-codorq-wig-crl', win: 0, pane: 3 }, ['lead'])
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    // Created as draft and flipped to ready directly so no task-created assigned wake is
    // pending when the role post arrives.
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Dev-role task assigned to the dev',
      status: 'draft',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['a'], testPlan: ['b'] }
    })
    db.raw().prepare(`UPDATE tasks SET status = 'ready' WHERE id = ?`).run(task.id)
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/role/dev`,
      sender: 'lead',
      message: 'dev lane attention',
      timestamp: new Date().toISOString(),
      metadata: { type: 'instruction', audience: [{ type: 'role', role: 'dev' }] }
    })
    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/lead`,
      sender: dev.id,
      message: 'lead attention',
      timestamp: new Date().toISOString(),
      metadata: { type: 'instruction', audience: [{ type: 'role', role: 'lead' }] }
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 2, 'role and lead attention each wake one bound target')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes(dev.displayName || dev.id) &&
        row.message.includes('channel_attention_role_topic')
      ),
      'role channel wake records the role target'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes(lead.displayName || lead.id) &&
        row.message.includes('channel_attention_lead_topic')
      ),
      'lead channel wake records the lead target'
    )
  } finally {
    await db.close()
  }
})

test('channel attention with no live terminal binding records fallback-only skip', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-channel-missing-binding'
    service.upsertWorkspace({ id: wsId, title: 'Channel missing binding wake', paths: ['/tmp/ws-wig-channel-missing-binding'] })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      sender: 'lead',
      message: 'direct attention',
      timestamp: new Date().toISOString(),
      metadata: { type: 'instruction' }
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'missing binding falls back to durable attention only')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('no-terminal-control (missing_binding)')
      ),
      'missing terminal binding records a skipped wake without throwing'
    )
  } finally {
    await db.close()
  }
})

test('channel attention refuses a stale terminal binding without current channel-state', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-channel-no-channel-state'
    service.upsertWorkspace({ id: wsId, title: 'Channel no channel-state wake', paths: ['/tmp/ws-wig-channel-no-channel-state'] })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: dev.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-wig-cncs',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 5
    })
    const past = new Date(Date.now() - 20_000).toISOString()
    db.raw().prepare(`UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(past, past, dev.id)
    db.raw().prepare(`UPDATE agent_instances SET updated_at = ? WHERE id = ?`).run(past, dev.id)
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      sender: 'lead',
      message: 'direct attention',
      timestamp: new Date().toISOString(),
      metadata: { type: 'instruction' }
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'channel attention must not wake a stale no-channel-state binding')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('not dispatchable: no_current_channel_state')
      ),
      'channel attention uses the canonical dispatchability diagnostic for stale terminal targets'
    )
  } finally {
    await db.close()
  }
})

test('channel attention skips a paused directly targeted agent', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-channel-agent-paused'
    service.upsertWorkspace({ id: wsId, title: 'Channel paused agent wake', paths: ['/tmp/ws-wig-channel-agent-paused'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-cap', win: 0, pane: 4 })
    service.updateAgentInstance({ agentId: dev.id, metadata: { paused: true } })
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      sender: 'lead',
      message: 'paused agent attention',
      timestamp: new Date().toISOString(),
      metadata: { type: 'instruction' }
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'paused agent suppresses channel wake')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('agent is paused')
      ),
      'paused agent suppression records audit evidence'
    )
  } finally {
    await db.close()
  }
})

test('channel attention respects pause and cooldown suppression', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-channel-suppression'
    service.upsertWorkspace({ id: wsId, title: 'Channel suppression wake', paths: ['/tmp/ws-wig-channel-suppression'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-cs', win: 0, pane: 4 })
    await service.setWorkspaceStatusAsync(wsId, 'paused')
    calls.length = 0

    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      sender: 'lead',
      message: 'paused attention',
      timestamp: new Date().toISOString(),
      metadata: { type: 'instruction' }
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'paused workspace suppresses channel wake')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('workspace paused: automated wake suppressed')
      ),
      'pause suppression records audit evidence'
    )

    await service.setWorkspaceStatusAsync(wsId, 'active')
    calls.length = 0
    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      sender: 'lead',
      message: 'first active attention',
      timestamp: new Date().toISOString(),
      metadata: { type: 'instruction' }
    })
    await service.handleChannelAttentionWakeAsync({
      topic: `workspace/${wsId}/agent/${dev.id}`,
      sender: 'lead',
      message: 'second active attention',
      timestamp: new Date().toISOString(),
      metadata: { type: 'instruction' }
    })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, 'rapid repeated channel wakes are cooldown deduped')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake deduped') &&
        row.message.includes('channel_attention_direct_agent_topic')
      ),
      'cooldown suppression records dedupe evidence'
    )
  } finally {
    await db.close()
  }
})

test('rapid repeated assigned wakes are deduped to a single injection', async () => {
  const calls: string[][] = []
  const runner = recordingWakeRunner(calls)
  const { db, service } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-wig-dedupe'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard dedupe', paths: ['/tmp/ws-wig-dedupe'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-d', win: 0, pane: 4 })
    calls.length = 0
    const awaitAssignedWakes = trackAssignedWakes(service)

    createReadyAssignedTask(service, wsId, dev.id, 'Dedupe task 1')
    const secondTask = createReadyAssignedTask(service, wsId, dev.id, 'Dedupe task 2')
    await awaitAssignedWakes()
    const secondAfter = await service.getTaskByIdAsync(secondTask.id)
    assert.equal(secondAfter?.metadata?.directedWakeRedelivery, undefined,
      'normal concurrent delivery contention must not schedule directed redelivery')
    assert.ok(schedulerRows(service, wsId).some(row =>
      row.metadata?.kind === 'scheduler_wake_deduped' &&
      row.metadata?.taskId === secondTask.id &&
      row.metadata?.reason === 'wake_delivery_in_progress'
    ), 'the concurrent attempt records the exact transient mutex refusal')

    const paste = calls.filter((c) => c[0] === 'paste-buffer')
    assert.equal(paste.length, 1, 'only the first wake injects; the rapid follow-up is deduped per binding')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.includes('Scheduler wake deduped')
      ),
      `the rate-limited second wake is recorded as deduped: ${JSON.stringify(schedulerRows(service, wsId))}`
    )
  } finally {
    await db.close()
  }
})

test('role-ready rate limiting does not unpin or recover the selected agent', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-wig-role-ready-rate-limited'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard role-ready rate limit', paths: ['/tmp/ws-wig-role-ready-rate-limited'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-rrl', win: 0, pane: 1 })

    createReadyAssignedTask(service, wsId, dev.id, 'Prime pending wake acknowledgement')
    await tick()
    const leadRowsBefore = service.listChannelHistory(`workspace/${wsId}/lead`, 20).length
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Role-ready rate-limited task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()

    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, dev.id, 'transient rate limiting must preserve the role-ready assignment')
    assert.equal(assigned?.metadata?.lastWakeDeliveryFailure, undefined, 'transient rate limiting must not record recovery failure metadata')
    assert.equal(
      service.listChannelHistory(`workspace/${wsId}/lead`, 20).length,
      leadRowsBefore,
      'transient role-ready rate limiting must not alert the lead'
    )
  } finally {
    await db.close()
  }
})

test('idle-tick rate limiting does not unpin or recover the selected agent', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-wig-idle-rate-limited'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard idle rate limit', paths: ['/tmp/ws-wig-idle-rate-limited'] })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Idle rate-limited task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()

    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-irl', win: 0, pane: 1 })
    const binding = await service.getTerminalBinding(dev.id, wsId)
    assert.ok(binding)
    const pendingAcks = (service as any).pendingAcks as Map<string, number>
    pendingAcks.set(binding.id, Date.now())
    const leadRowsBefore = new Set(service.listChannelHistory(`workspace/${wsId}/lead`, 20).map(row => row.messageId))
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, dev.id, 'transient rate limiting must preserve the idle-tick assignment')
    assert.equal(assigned?.metadata?.lastWakeDeliveryFailure, undefined, 'idle-tick rate limiting must not record recovery failure metadata')
    const newLeadRows = service.listChannelHistory(`workspace/${wsId}/lead`, 20)
      .filter(row => !leadRowsBefore.has(row.messageId))
    assert.equal(newLeadRows.length, 1, 'only the resolved prior routing refusal reaches the lead')
    assert.equal(newLeadRows[0].metadata?.kind, 'dispatch_no_eligible_agent_resolved')
    assert.equal(newLeadRows[0].metadata?.taskId, task.id)
  } finally {
    await db.close()
  }
})

test('assigned wake dedupe is keyed by physical pane target, not only binding id', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-target-dedupe'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard target dedupe', paths: ['/tmp/ws-wig-target-dedupe'] })
    const dev1 = await registerBoundAgent(service, wsId, 'sess-dev-1', { name: 'tns-codorq-wig-td', win: 0, pane: 6 })
    const dev2 = await registerBoundAgent(service, wsId, 'sess-dev-2', { name: 'tns-codorq-wig-td', win: 0, pane: 7 })
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET tmux_session_name = 'tns-codorq-wig-td',
          tmux_window_index = 0,
          tmux_pane_index = 6,
          tmux_pane_id = ?
      WHERE agent_id = ?
    `).run(namespacedPaneId(6), dev2.id)
    calls.length = 0
    const awaitAssignedWakes = trackAssignedWakes(service)

    createReadyAssignedTask(service, wsId, dev1.id, 'Target dedupe task 1')
    const secondTask = createReadyAssignedTask(service, wsId, dev2.id, 'Target dedupe task 2')
    await awaitAssignedWakes()
    const secondAfter = await service.getTaskByIdAsync(secondTask.id)
    assert.equal(secondAfter?.metadata?.directedWakeRedelivery, undefined,
      'normal concurrent delivery contention must not schedule directed redelivery')
    assert.ok(schedulerRows(service, wsId).some(row =>
      row.metadata?.kind === 'scheduler_wake_deduped' &&
      row.metadata?.taskId === secondTask.id &&
      row.metadata?.reason === 'wake_delivery_in_progress'
    ), 'the concurrent attempt records the exact transient mutex refusal')

    const paste = calls.filter((c) => c[0] === 'paste-buffer')
    assert.equal(paste.length, 1, 'duplicate live bindings for one pane must not inject two wake prompts')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake deduped') &&
        row.message.includes('Target dedupe task 2')
      ),
      `the second binding id on the same pane is recorded as target-deduped: ${JSON.stringify(schedulerRows(service, wsId))}`
    )
  } finally {
    await db.close()
  }
})

test('role-ready wake assigns the selected non-lead agent before injecting', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-role-ready-assign'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard role ready assign', paths: ['/tmp/ws-wig-role-ready-assign'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-rra', win: 0, pane: 2 })
    calls.length = 0

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Role-ready assigned before wake',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()

    const paste = calls.filter((c) => c[0] === 'paste-buffer')
    assert.equal(paste.length, 1, 'role-ready work still wakes a reachable non-lead agent')
    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, dev.id, 'role-ready wake must first pin work to the selected agent')
    assert.equal(metadataView(assigned).dispatchDecision?.reasonCode, 'idle_agent_dispatched')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake sent') &&
        row.message.includes('reason role_ready')
      ),
      'role-ready wake records sent evidence after assignment'
    )
  } finally {
    await db.close()
  }
})

test('role-ready wake reroutes when the selected agent wake target is degraded', async () => {
  const calls: string[][] = []
  const record = recordingWakeRunner(calls)
  const runner: TmuxRunner = (args) => {
    const targetIndex = args.indexOf('-t')
    const target = targetIndex >= 0 ? args[targetIndex + 1] : ''
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { status: 0, stdout: target.includes('tns-codorq-wig-reroute-a') ? 'zsh\n' : 'claude\n', stderr: '' }
    }
    if (args[0] === 'capture-pane' && target.includes('tns-codorq-wig-reroute-a')) return { status: 0, stdout: '$ \n', stderr: '' }
    return record(args)
  }
  const { db, service } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-wig-role-ready-reroute'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard role ready reroute', paths: ['/tmp/ws-wig-role-ready-reroute'] })
    const degraded = await registerBoundAgent(service, wsId, 'sess-dev-reroute-a', { name: 'tns-codorq-wig-reroute-a', win: 0, pane: 1 })
    const fallback = await registerBoundAgent(service, wsId, 'sess-dev-reroute-b', { name: 'tns-codorq-wig-reroute-b', win: 0, pane: 2 })
    calls.length = 0

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Role-ready reroutes after degraded wake',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()

    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, fallback.id, 'failed wake target is unpinned and rerouted to another wakeable dev')
    assert.equal(metadataView(assigned).lastWakeDeliveryFailure?.failedAgentId, degraded.id)
    assert.equal(metadataView(assigned).lastWakeDeliveryFailure?.failedReason, 'target_shell_prompt_no_agent_cli')
    assert.ok(
      calls.some((call) => call[0] === 'paste-buffer' && call.includes('tns-codorq-wig-reroute-b:0.2')),
      'fallback agent receives the wake injection'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake retried') &&
        row.message.includes('fallback wake after')
      ),
      'recovery is durable in scheduler wake history'
    )
  } finally {
    await db.close()
  }
})

for (const status of ['changes_required', 'qa_failed'] as const) {
  test(`role-ready wake assigns ${status} fix-back work to an implementation agent`, async () => {
    const { db, service, calls } = await newService()
    try {
      const wsId = `ws-wig-role-ready-${status.replace('_', '-')}`
      service.upsertWorkspace({ id: wsId, title: `Wake guard ${status}`, paths: [`/tmp/${wsId}`] })
      const dev = await registerBoundAgent(service, wsId, `sess-dev-${status}`, { name: `codorq-wig-${status}`, win: 0, pane: 2 })
      await registerBoundAgent(service, wsId, `sess-reviewer-${status}`, { name: `codorq-wig-${status}-reviewer`, win: 0, pane: 3 }, ['reviewer'])
      calls.length = 0

      const task = service.createTask({
        listId: `work::workspace-${wsId}`,
        title: `${status} implementation follow-up`,
        status: 'draft',
        actorAgent: 'human',
        metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
      })
      await (service as any).writeSchedulerTaskStateAsync(wsId, task, {
        status,
        metadata: { ...(task.metadata || {}), requiredRoles: ['dev'] },
        eventReason: 'test_fix_back_role_ready'
      })
      const current = await service.getTaskByIdAsync(task.id)
      await (service as any).maybeWakeRoleReadyAgentForTaskAsync(current, 'task_updated')
      await tick()

      const paste = calls.filter((c) => c[0] === 'paste-buffer')
      assert.equal(paste.length, 1, `${status} work wakes the selected implementation agent`)
      const assigned = await service.getTaskByIdAsync(task.id)
      assert.equal(assigned?.metadata?.assignedAgentId, dev.id, `${status} work is pinned before wake`)
      assert.equal(metadataView(assigned).dispatchDecision?.reasonCode, 'idle_agent_dispatched')
      assert.ok(
        schedulerRows(service, wsId).some((row) =>
          typeof row.message === 'string' &&
          row.message.includes('Scheduler wake sent') &&
          row.message.includes(`${status} implementation follow-up`) &&
          row.message.includes('reason role_ready')
        ),
        `${status} wake records sent evidence`
      )
    } finally {
      await db.close()
    }
  })
}

test('stage return transitions wake the last implementation owner', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-stage-return-implementation'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard stage return implementation', paths: ['/tmp/ws-wig-stage-return-implementation'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-return', { name: 'tns-codorq-wig-return-dev', win: 0, pane: 1 })
    const reviewer = await registerBoundAgent(service, wsId, 'sess-reviewer-return', { name: 'tns-codorq-wig-return-reviewer', win: 0, pane: 2 }, ['reviewer'])
    const qa = await registerBoundAgent(service, wsId, 'sess-qa-return', { name: 'tns-codorq-wig-return-qa', win: 0, pane: 3 }, ['qa'])

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Stage return wakes implementer',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    await tick()

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await tick()
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await tick()
    ;(service as any).pendingAcks.clear()
    ;(service as any).pendingWakeTargets.clear()
    calls.length = 0

    const changesRequired = service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })
    await tick()

    assert.equal(changesRequired.metadata?.assignedAgentId, dev.id, 'changes_required returns to the last implementer')
    assert.ok(
      calls.some((c) => c[0] === 'paste-buffer' && c.includes('tns-codorq-wig-return-dev:0.1')),
      'changes_required wakes the implementer'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake sent') &&
        row.message.includes('Stage return wakes implementer') &&
        row.message.includes(dev.displayName || dev.id)
      ),
      'changes_required wake records implementer evidence'
    )

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await tick()
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await tick()
    service.updateTask({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    await tick()
    ;(service as any).pendingAcks.clear()
    ;(service as any).pendingWakeTargets.clear()
    calls.length = 0

    const qaFailed = service.updateTask({ id: task.id, status: 'qa_failed', actorAgentId: qa.id })
    await tick()

    assert.equal(qaFailed.metadata?.assignedAgentId, dev.id, 'qa_failed returns to the last implementer')
    assert.ok(
      calls.some((c) => c[0] === 'paste-buffer' && c.includes('tns-codorq-wig-return-dev:0.1')),
      'qa_failed wakes the implementer'
    )
    assert.equal(metadataView(qaFailed).requiredRoles?.[0], 'dev')
  } finally {
    await db.close()
  }
})

test('fix-back role-ready wake escalates to lead attention when no implementation agent is dispatchable', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-fix-back-no-dev'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard fix-back no dev', paths: ['/tmp/ws-wig-fix-back-no-dev'] })
    await registerBoundAgent(service, wsId, 'sess-reviewer-no-dev', { name: 'tns-codorq-wig-no-dev-reviewer', win: 0, pane: 2 }, ['reviewer'])
    calls.length = 0

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Fix-back needs unavailable implementation owner',
      status: 'draft',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await (service as any).writeSchedulerTaskStateAsync(wsId, task, {
      status: 'changes_required',
      metadata: { ...(task.metadata || {}), requiredRoles: ['dev'] },
      eventReason: 'test_fix_back_no_dev'
    })
    const current = await service.getTaskByIdAsync(task.id)
    await (service as any).maybeWakeRoleReadyAgentForTaskAsync(current, 'task_updated')
    await tick()

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no incompatible reviewer wake is injected')
    const leadRows = service.listChannelHistory(`workspace/${wsId}/lead`, 20)
    assert.ok(
      leadRows.some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('no suitable bound agent') &&
        row.message.includes('Fix-back needs unavailable implementation owner') &&
        row.message.includes('changes_required') &&
        row.message.includes('role dev')
      ),
      'no eligible fix owner is surfaced to lead attention with task/status/role evidence'
    )
  } finally {
    await db.close()
  }
})

test('a held task outside every release is never assigned or woken until the hold is cleared', async () => {
  // Task 509ae8be: releaseExecution 'hold' on a task with no release was ignored, so ready-queue
  // fill kept assigning and waking idle agents for deliberately held work.
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-held-no-release'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard held task', paths: ['/tmp/ws-wig-held-no-release'] })
    const live = await registerBoundAgent(service, wsId, 'sess-held-live', { name: 'tns-codorq-wig-held', win: 0, pane: 1 })
    calls.length = 0

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Held outside a release',
      status: 'ready',
      actorAgent: 'human',
      releaseExecution: 'hold',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    assert.equal((await service.getTaskByIdAsync(task.id))?.releaseId ?? null, null, 'precondition: no release')
    await tick()
    await tick()

    const held = await service.getTaskByIdAsync(task.id)
    assert.equal(held?.metadata?.assignedAgentId, undefined, 'a held task is not assigned')
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0, 'and nobody is woken for it')
    // A lead pin on held work is reported as held, not as work to start.
    const pinned = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Held and pinned',
      status: 'ready',
      actorAgent: 'human',
      releaseExecution: 'hold',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], assignedAgentId: live.id }
    })
    const work = await service.workspaceMyWork(wsId, live.id, 5, { detail: 'full' }) as any
    const listed = (rows: any[] | undefined, id: string) => (rows || []).some((row: any) => row.id === id)
    assert.equal(listed(work.assignedToMe, pinned.id), false, 'held work is not offered as assigned')
    assert.equal(listed(work.readyForMyRoles?.dev, task.id), false, 'nor as role-ready')
    assert.equal(listed(work.releaseHeld, pinned.id), true, 'it is listed as held')
    await service.updateTaskAsync({ id: pinned.id, status: 'cancelled' })

    await service.updateTaskAsync({ id: task.id, releaseExecution: 'inherit' })
    await tick()
    const released = await service.getTaskByIdAsync(task.id)
    assert.equal(released?.metadata?.assignedAgentId, live.id, 'clearing the hold restores normal dispatch')
  } finally {
    await db.close()
  }
})

for (const status of ['changes_required', 'qa_failed'] as const) {
  test(`a held task reopened to ${status} is not assigned or woken for dev rework until the hold is cleared`, async () => {
    // QA finding 49c570e8: the hold gated only 'ready', so a held task bounced by review or QA was
    // dispatched to an idle dev, which is the duplicate implementation the hold exists to stop.
    const { db, service, calls } = await newService()
    try {
      const wsId = `ws-wig-held-${status}`
      service.upsertWorkspace({ id: wsId, title: 'Wake guard held rework', paths: [`/tmp/${wsId}`] })
      const live = await registerBoundAgent(service, wsId, `sess-held-${status}`, { name: `tns-codorq-wig-${status}`, win: 0, pane: 1 })
      calls.length = 0

      const task = service.createTask({
        listId: `work::workspace-${wsId}`,
        title: `Held rework in ${status}`,
        status: 'draft',
        actorAgent: 'human',
        releaseExecution: 'hold',
        metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
      })
      await (service as any).writeSchedulerTaskStateAsync(wsId, task, {
        status,
        metadata: { ...(task.metadata || {}), requiredRoles: ['dev'] },
        eventReason: `test_held_${status}`
      })
      await (service as any).maybeWakeRoleReadyAgentForTaskAsync(await service.getTaskByIdAsync(task.id), 'task_updated')
      await tick()
      await tick()

      const held = await service.getTaskByIdAsync(task.id)
      assert.equal(held?.status, status)
      assert.equal(held?.metadata?.assignedAgentId, undefined, 'held rework is not assigned')
      assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0, 'and nobody is woken for it')
      const work = await service.workspaceMyWork(wsId, live.id, 5, { detail: 'full' }) as any
      assert.equal((work.readyForMyRoles?.dev || []).some((row: any) => row.id === task.id), false, 'nor offered as role-ready')

      const gatekeeper = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['reviewer', 'qa'], sessionId: `sess-gate-${status}` })
      await service.updateTaskAsync({ id: task.id, releaseExecution: 'inherit', actorAgentId: gatekeeper.id })
      await (service as any).maybeWakeRoleReadyAgentForTaskAsync(await service.getTaskByIdAsync(task.id), 'task_updated')
      await tick()
      const released = await service.getTaskByIdAsync(task.id)
      assert.equal(released?.metadata?.assignedAgentId, live.id, 'clearing the hold restores rework dispatch')
    } finally {
      await db.close()
    }
  })
}

test('role-ready wake never assigns a no-channel-state ghost when a live agent exists', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-role-ready-ghost-live'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard role ready ghost live', paths: ['/tmp/ws-wig-role-ready-ghost-live'] })

    const ghost = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-ghost' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: ghost.id,
      sessionId: 'sess-ghost',
      tmuxSessionName: 'tns-codorq-wig-ghost-live',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    const live = await registerBoundAgent(service, wsId, 'sess-live', { name: 'tns-codorq-wig-ghost-live', win: 0, pane: 2 })
    calls.length = 0

    const { diagnostics, dispatchable } = await service.getDispatchableAgentsAsync(wsId)
    assert.equal(diagnostics.find((diag) => diag.agentId === ghost.id)?.reason, 'no_current_channel_state')
    assert.equal(dispatchable.some((agent) => agent.id === ghost.id), false, 'ghost must not be in the dispatchable candidate set')
    assert.ok(dispatchable.some((agent) => agent.id === live.id), 'live runtime-session-backed agent remains dispatchable')

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Role-ready skips ghost',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()

    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, live.id, 'role-ready queue fill must assign the live agent, not the ghost')
    assert.equal(metadataView(assigned).dispatchDecision?.assignedAgentId, live.id)
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1, 'only the live agent receives a wake')
  } finally {
    await db.close()
  }
})

test('role-ready wake leaves work unassigned when only a no-channel-state ghost is available', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-role-ready-ghost-only'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard role ready ghost only', paths: ['/tmp/ws-wig-role-ready-ghost-only'] })

    const ghost = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-ghost-only' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: ghost.id,
      sessionId: 'sess-ghost-only',
      tmuxSessionName: 'tns-codorq-wig-ghost-only',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    calls.length = 0

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Role-ready ghost only remains queued',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()

    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, undefined, 'ghost-only queue fill must leave the task in the role queue')
    assert.equal((assigned?.metadata?.dispatchDecision as any)?.outcome, 'no_eligible_agent')
    assert.equal((assigned?.metadata?.dispatchDecision as any)?.reasonCode, 'no_agents_in_scan')
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0, 'ghost-only queue fill must not inject a wake')
  } finally {
    await db.close()
  }
})

test('role-ready wake does not assign dev-only work to reviewer/qa-only agents', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-role-ready-dev-only'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard dev-only role filter', paths: ['/tmp/ws-wig-role-ready-dev-only'] })
    await registerBoundAgent(service, wsId, 'sess-reviewer-qa', { name: 'tns-codorq-wig-dev-only', win: 0, pane: 1 }, ['reviewer', 'qa'])
    calls.length = 0

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Dev-only ready work stays unassigned',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()

    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, undefined, 'reviewer/qa-only agent must not be assigned dev-only ready work')
    assert.equal((assigned?.metadata?.dispatchDecision as any)?.outcome, 'no_eligible_agent')
    assert.equal((assigned?.metadata?.dispatchDecision as any)?.reasonCode, 'role_mismatch')
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0, 'incompatible reviewer/qa-only agent must not receive a wake')
  } finally {
    await db.close()
  }
})

test('workspace_my_work repairs dev-only ready work pinned to reviewer/qa-only agents', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-repair-dev-only-pin'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard dev-only pin repair', paths: ['/tmp/ws-wig-repair-dev-only-pin'] })
    const reviewerQa = await registerBoundAgent(service, wsId, 'sess-reviewer-qa', { name: 'tns-codorq-wig-repair', win: 0, pane: 1 }, ['reviewer', 'qa'])
    calls.length = 0

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Dev-only bad reviewer/qa pin',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(
      JSON.stringify({
        ...(task.metadata || {}),
        namespace: 'work',
        assignedAgentId: reviewerQa.id
      }),
      task.id
    )
    ;(service as any).invalidateCaches(wsId)
    const badPin = await service.getTaskByIdAsync(task.id)
    assert.ok(badPin)
    await (service as any).maybeWakeAssignedAgentForTaskAsync(badPin, 'task_updated')
    await tick()

    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0, 'bad role pin must not receive an assigned wake')
    const reviewerWork = await service.workspaceMyWork(wsId, reviewerQa.id, 5, { includeRecentResults: false })
    assert.equal(reviewerWork.ok, true)
    assert.equal(
      reviewerWork.ok && reviewerWork.assignedToMe.some((entry) => entry.id === task.id),
      false,
      'repaired bad role pin must not appear in assignedToMe for reviewer/qa-only agents'
    )
    const repaired = await service.getTaskByIdAsync(task.id)
    assert.equal(repaired?.metadata?.assignedAgentId, undefined, 'repair clears incompatible assignedAgentId')
    assert.equal(metadataView(repaired).dispatchDecision?.reasonCode, 'invalid_assignment_for_roles')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('do not satisfy requiredRoles dev')
      ),
      'wake suppression records the role mismatch for diagnosis'
    )
  } finally {
    await db.close()
  }
})

test('lead-event wake is suppressed when the lead has no concrete work', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-lead-empty'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard empty lead', paths: ['/tmp/ws-wig-lead-empty'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-lead' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead',
      tmuxSessionName: 'tns-codorq-wig-lead',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 5
    })
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET last_heartbeat_at = '${backdatedIso()}',
              updated_at = '${backdatedIso()}'
      WHERE agent_id = ?
    `).run(lead.id)
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = '${backdatedIso()}',
              updated_at = '${backdatedIso()}'
      WHERE agent_id = ?
    `).run(lead.id)
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['Channel attention with no concrete task'])

    assert.strictEqual(
      calls.filter((c) => c[0] === 'paste-buffer').length,
      0,
      'lead-event wake must not inject into an idle lead pane with no concrete work'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('no actionable work')
      ),
      'empty lead wake outcome is recorded for dedupe/noise diagnosis'
    )
  } finally {
    await db.close()
  }
})

/**
 * Behaviour change, task 318f83d6 (work-conservation watchdog).
 *
 * This test previously asserted `calls.length === 0`: unassigned role-ready work was
 * never allowed to wake the lead, on the reasoning that `ready` is a worker pull queue
 * and the lead should not be nagged to do a worker's job.
 *
 * That reasoning holds only while a worker exists to pull. This fixture is the case
 * where none does — the lead is the sole registered agent — and the old expectation
 * made the workspace silent by design: nobody pulls, nothing wakes, and the operator
 * has to type `c` to discover it. That is the exact failure 318f83d6 was filed on, so
 * the wake expectation is inverted on purpose.
 *
 * What has NOT changed, and is still asserted below: role-ready work must not be
 * pinned to the lead. Waking the lead to route work is not the same as making the lead
 * the implementer, and conflating the two is what the original test was really guarding.
 */
test('lead-event wake escalates unassigned role-ready work when no non-lead worker exists, without pinning it to the lead', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-lead-role-ready'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard lead role ready', paths: ['/tmp/ws-wig-lead-role-ready'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead',
      tmuxSessionName: 'tns-codorq-wig-lead-rr',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 6
    })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Unassigned role-ready lead noise task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['Channel attention with only role-ready work'])

    // Deliberately asserting the decision, not the keystroke. This fixture has no
    // occupant/pane evidence for the lead target, so injection is refused by a later
    // gate regardless of the stall — end-to-end delivery is proven in the dedicated
    // work-conservation live test instead. What matters here is that the condition is
    // now detected and carries a concrete, routable payload, where before it was
    // invisible.
    const report = await service.workspaceIdleReport(wsId)
    assert.equal(report.workConservation?.stalled, true)
    assert.deepEqual(report.workConservation?.taskIds, [task.id], 'the wake must carry the concrete task id')
    assert.equal(report.workConservation?.stalledTasks[0].cause, 'no_eligible_actor')
    assert.equal(report.workConservation?.stalledTasks[0].role, 'dev', 'and the missing role')

    const unchanged = await service.getTaskByIdAsync(task.id)
    assert.equal(unchanged?.metadata?.assignedAgentId, undefined, 'lead event must not pin role-ready work to the lead')
  } finally {
    await db.close()
  }
})

test('lead-event wake is suppressed after a recent bound work call', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-lead-active-pane'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard active lead pane', paths: ['/tmp/ws-wig-lead-active-pane'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead-ap' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-ap' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    providers.get(service)?.declare({ id: namespacedPaneId(7), session: 'tns-codorq-wig-lead-ap', window: 0, index: 7, family: 'claude' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-ap',
      tmuxSessionName: 'tns-codorq-wig-lead-ap',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 7
    })
    // Give the lead an assigned ready task so concrete work guard passes. Use
    // an executable worker role the lead has; lead-only tasks are coordination
    // containers and must not reopen lead-lane dispatch loops.
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lead active task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: lead.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    // Simulate a bound non-lifecycle MCP call, not background heartbeat maintenance.
    await service.touchLivenessAsync('sess-lead-ap', undefined, true)
    const key = `${wsId}::${lead.id}`
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    ;(service as any).lastLeadWakeFingerprints.delete(key)
    ;(service as any).pendingAcks.clear()
    ;(service as any).pendingWakeTargets.clear()
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['New blocked task needs routing'])

    assert.equal(
      calls.some((call) => call[0] === 'send-keys'),
      false,
      'lead-event wake must be suppressed after a recent bound work call'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake attention')
      ),
      'active-lead suppression must record a durable attention event in scheduler channel'
    )
  } finally {
    await db.close()
  }
})

test('lead-event wake skips terminal injection when the lead pane was active seconds ago (mid-turn gap, not idle)', async () => {
  // Regression for 31b61ded: an actively-working lead emits MCP calls with gaps of seconds
  // to tens of seconds. The old window reused the 2s trigger debounce, so a ~90s gap read as
  // idle and let terminal injection through mid-work. The activity window must span normal
  // active-work gaps; the wake still lands as a durable attention event.
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-lead-recent-pane'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard recently active lead pane', paths: ['/tmp/ws-wig-lead-recent-pane'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead-rp' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-rp' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    providers.get(service)?.declare({ id: namespacedPaneId(9), session: 'tns-codorq-wig-lead-rp', window: 0, index: 9, family: 'claude' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-rp',
      tmuxSessionName: 'tns-codorq-wig-lead-rp',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 9
    })
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lead recent task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: lead.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    // Bound work call 90s ago: well outside the old 2s debounce window but firmly inside the
    // 120s activity window — the lead is mid-work between tool calls, not idle. ISO-8601
    // UTC so Date.parse aligns with Date.now() (SQLite datetime('now', ...) is TZ-less
    // and misparses).
    const recentHeartbeat = new Date(Date.now() - 90_000).toISOString()
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET last_heartbeat_at = ?,
          updated_at = ?
      WHERE agent_id = ?
    `).run(recentHeartbeat, recentHeartbeat, lead.id)
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = ?,
          updated_at = ?
      WHERE agent_id = ?
    `).run(recentHeartbeat, recentHeartbeat, lead.id)
    await service.touchLivenessAsync('sess-lead-rp', recentHeartbeat, true)
    const key = `${wsId}::${lead.id}`
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    ;(service as any).lastLeadWakeFingerprints.delete(key)
    ;(service as any).pendingAcks.clear()
    ;(service as any).pendingWakeTargets.clear()
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['New blocked task needs routing'])

    assert.equal(
      calls.some((call) => call[0] === 'send-keys' || call[0] === 'paste-buffer'),
      false,
      'a lead active 90s ago is mid-work; terminal injection must be skipped'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake attention')
      ),
      'mid-work skip must still record a durable attention event in scheduler channel'
    )
  } finally {
    await db.close()
  }
})

test('lead-event wake is suppressed when lead pane visibly shows active work', async () => {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    tmuxDeliverySleeper: () => {},
    tmuxRunner: (args) => {
      calls.push([...args])
      if (args[0] === 'capture-pane') {
        return { status: 0, stdout: '• Working (3m 10s · esc to interrupt)\n\n› Use /skills to list available skills\n', stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-wig-lead-visible-work'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard visible lead work', paths: ['/tmp/ws-wig-lead-visible-work'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead-visible' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-visible' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-visible',
      tmuxSessionName: 'tns-codorq-wig-lead-visible',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 8
    })
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lead visible busy task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: lead.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    const key = `${wsId}::${lead.id}`
    ;(service as any).lastLeadWakeTimes.set(key, 0)
    ;(service as any).lastLeadWakeFingerprints.delete(key)
    ;(service as any).pendingAcks.clear()
    ;(service as any).pendingWakeTargets.clear()
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['Lead has new checkpoint work'])

    assert.ok(calls.some((call) => call[0] === 'capture-pane'), 'lead wake probes the pane before injecting')
    assert.equal(
      calls.some((call) => call[0] === 'send-keys'),
      false,
      'lead-event wake must not inject while the lead pane visibly shows active work'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake attention')
      ),
      'busy-lead suppression must record a durable attention event'
    )
  } finally {
    await db.close()
  }
})

test('lead-event wake fires when the lead pane is idle and a state-change trigger is present', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-lead-idle-pane'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard idle lead pane', paths: ['/tmp/ws-wig-lead-idle-pane'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead-ip' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-ip' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-ip',
      tmuxSessionName: 'tns-codorq-wig-lead-ip',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 8
    })
    // Give the lead an assigned ready task so concrete work guard passes. Use
    // an executable worker role the lead has; lead-only tasks are coordination
    // containers and must not reopen lead-lane dispatch loops.
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lead idle task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: lead.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    // Back-date the binding and session heartbeats past the lead activity window (default
    // 120s) so the lead reads as genuinely idle. Kept below the pre-stale keepalive
    // threshold (~360s). Use ISO-8601 UTC timestamps (same format as touchLiveness) so
    // Date.parse matches Date.now()'s UTC epoch; SQLite datetime('now', ...) yields a
    // TZ-less string that Date.parse misreads as local time.
    const idleHeartbeat = new Date(Date.now() - 180_000).toISOString()
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET last_heartbeat_at = ?,
          updated_at = ?
      WHERE agent_id = ?
    `).run(idleHeartbeat, idleHeartbeat, lead.id)
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = ?,
          updated_at = ?
      WHERE agent_id = ?
    `).run(idleHeartbeat, idleHeartbeat, lead.id)
    calls.length = 0
    ;(service as any).pendingAcks.clear()
    ;(service as any).pendingWakeTargets.clear()

    await (service as any).flushLeadWakeAsync(wsId, ['New qa_failed task needs routing'])

    const paste = calls.filter((c) => c[0] === 'paste-buffer')
    assert.equal(paste.length, 1, 'lead-event wake must fire when the lead pane is idle and concrete work exists')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake sent')
      ),
      'lead idle + trigger fires exactly once and records sent evidence'
    )
  } finally {
    await db.close()
  }
})

test('explicit workspace_agent_prompt c-path bypasses no_actionable_work for lead/operator dispatch', async () => {
  // The marked one-line prompt is about 75 columns: a 120-column pane places it directly, while the
  // default 78-column composer would route it through the durable channel (claude-directed-wake.test.ts).
  const { db, service, calls } = await newService({ paneWidth: 120 })
  try {
    const wsId = 'ws-wig-worker-concrete'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard worker concrete', paths: ['/tmp/ws-wig-worker-concrete'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-cc', { name: 'tns-codorq-wig-cc', win: 0, pane: 9 })
    // Create a ready task for the dev role but NOT assigned to this agent.
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Unassigned role-ready worker task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    // Use a TZ-correct ISO-8601 (UTC) timestamp: SQLite's naive `datetime('now', ...)`
    // string is parsed by Date.parse as local time, which on a non-UTC host reads as
    // hours-stale and trips the stale_identity dispatch gate. The agent here is meant
    // to be recently idle but still live.
    const recentIso = new Date(Date.now() - 15_000).toISOString()
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = ?,
          updated_at = ?
      WHERE id = (SELECT session_id FROM agent_instances WHERE id = ?)
    `).run(recentIso, recentIso, dev.id)
    calls.length = 0

    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [dev.id], prompt: 'c roles: qa,dev', dryRun: false })

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1,
      'explicit workspace_agent_prompt should deliver even when only unassigned role-ready work exists')
    assert.deepEqual(result.refused, [])
    assert.deepEqual(result.sent, [dev.id])
    const delivered = calls.find((call) => call[0] === 'set-buffer')?.at(-1)
    assert.match(delivered || '', /^codorq-wake: directed runtime prompt \(not operator-typed\) — c roles: qa,dev$/,
      'explicit MCP delivery must carry runtime origin, not resemble a typed role declaration')
    assert.deepEqual(parseCheckInRoleRequest(delivered, { requireCheckInPrefix: true }), { ok: true, roles: [] })
  } finally {
    await db.close()
  }
})

test('pane prompts allow only the target agent or workspace lead and record unauthorized refusals', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-prompt-auth'
    service.upsertWorkspace({ id: wsId, title: 'Prompt authorization', paths: ['/tmp/ws-wig-prompt-auth'] })
    const target = await registerBoundAgent(service, wsId, 'sess-prompt-target', {
      name: 'tns-codorq-wig-prompt-auth',
      win: 0,
      pane: 3
    })
    const peer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-prompt-peer'
    })

    calls.length = 0
    for (const reason of ['prompt_caller_unresolved', 'prompt_caller_mismatch'] as const) {
      const invalid = await service.sendCheckInPromptAsync({
        workspaceId: wsId,
        agentIds: [target.id],
        prompt: 'c',
        caller: { kind: 'invalid', reason }
      })
      assert.equal(invalid.refused[0]?.reason, reason)
    }
    const refused = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [target.id],
      prompt: 'c',
      caller: { kind: 'agent', agentId: peer.id }
    })
    assert.equal(refused.refused[0]?.reason, 'prompt_caller_not_authorized')
    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false)
    assert.ok(schedulerRows(service, wsId).some((row) =>
      row.metadata?.reason === 'prompt_caller_not_authorized' &&
      row.metadata?.actorAgentId === peer.id &&
      row.metadata?.promptAuthor === 'agent'
    ))

    const self = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [target.id],
      prompt: 'c',
      caller: { kind: 'agent', agentId: target.id }
    })
    assert.deepEqual(self.sent, [target.id])

    ;(service as any).pendingWakeTargets.clear()
    ;(service as any).pendingWakeContexts.clear()
    ;(service as any).pendingAcks.clear()
    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead', 'dev'],
      sessionId: 'sess-prompt-lead'
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: lead.id,
      actorAgentId: lead.id,
      trigger: 'manual',
      leadState: 'locked'
    })
    const fromLead = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [target.id],
      prompt: 'c',
      caller: { kind: 'agent', agentId: lead.id }
    })
    assert.deepEqual(fromLead.sent, [target.id])
  } finally {
    await db.close()
  }
})

test('pane prompt bounds reject oversize and control characters while allowing newline and tab', async () => {
  // The bounds are family-independent. A Codex pane receives the allowed multi-line prompt directly;
  // a Claude pane would hand it off through the durable channel instead (claude-directed-wake.test.ts).
  const { db, service, calls } = await newService({ panePromptMaxBytes: 128, family: 'codex' })
  try {
    const wsId = 'ws-wig-prompt-bounds'
    service.upsertWorkspace({ id: wsId, title: 'Prompt bounds', paths: ['/tmp/ws-wig-prompt-bounds'] })
    const target = await registerBoundAgent(service, wsId, 'sess-prompt-bounds', {
      name: 'tns-codorq-wig-prompt-bounds',
      win: 0,
      pane: 4
    }, ['dev'], 'codex')

    calls.length = 0
    const oversize = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [target.id],
      prompt: '😀'.repeat(40),
      caller: { kind: 'operator' }
    })
    assert.equal(oversize.refused[0]?.reason, 'prompt_too_large')

    const markedOversize = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [target.id],
      prompt: 'x'.repeat(80),
      caller: { kind: 'operator' }
    })
    assert.equal(markedOversize.refused[0]?.reason, 'prompt_too_large',
      'the runtime marker counts toward the terminal payload limit')

    const control = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [target.id],
      prompt: 'c\u001b',
      caller: { kind: 'operator' }
    })
    assert.equal(control.refused[0]?.reason, 'prompt_control_characters')
    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false)

    const allowed = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [target.id],
      prompt: 'a\n\tb',
      caller: { kind: 'operator' }
    })
    assert.deepEqual(allowed.sent, [target.id])
    assert.ok(schedulerRows(service, wsId).some((row) =>
      row.metadata?.promptAuthor === 'operator' && row.metadata?.kind === 'scheduler_wake_sent'
    ))
  } finally {
    await db.close()
  }
})

test('explicit workspace_agent_prompt push overrides a pending unanswered wake that still dedupes the autonomous tick', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-override'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard override', paths: ['/tmp/ws-wig-override'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-override', { name: 'tns-codorq-wig-ov', win: 0, pane: 3 })
    // Simulate a wake sent moments ago that has not been acknowledged yet: the ack-window
    // dedupe (recentPendingWake) is the one genuinely time-bound gate the root-cause
    // diagnosis identified, and it is exactly what an unanswerable-pane deadlock (task
    // 3be60e49) leaves permanently armed, because the ack that clears it never arrives.
    ;((service as any).pendingWakeTargets as Map<string, number>).set('tns-codorq-wig-ov:0.3', Date.now())
    calls.length = 0

    // The autonomous scheduler tick still respects the pending ack.
    createReadyAssignedTask(service, wsId, dev.id, 'Autonomous tick assigned task')
    await tick()
    assert.equal(calls.some((c) => c[0] === 'paste-buffer'), false, 'autonomous tick keeps deduping a pending, unacknowledged wake')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.includes('Scheduler wake deduped')
      ),
      'autonomous tick refusal is recorded as deduped'
    )
    calls.length = 0

    // A deliberate lead/operator push to the same pane must not be silently suppressed by
    // that same dedupe (AC1).
    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [dev.id], prompt: 'c', dryRun: false })

    assert.deepEqual(result.refused, [])
    assert.deepEqual(result.sent, [dev.id])
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1,
      'explicit operator/lead push overrides the pending-ack veto that still blocks the autonomous tick')
  } finally {
    await db.close()
  }
})

test('lead-event wake respects cooldown and suppresses an unchanged pending wake', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-lead-dedupe'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard lead dedupe', paths: ['/tmp/ws-wig-lead-dedupe'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead-dedupe' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-dedupe', tmuxSessionName: 'tns-codorq-wig-lead-dedupe' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-dedupe',
      tmuxSessionName: 'tns-codorq-wig-lead-dedupe',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 10
    })

    // Give the lead an assigned ready task so concrete work guard passes. Use
    // an executable worker role the lead has; lead-only tasks are coordination
    // containers and must not reopen lead-lane dispatch loops.
    const initialTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lead ready task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    // Assign after creation so the background task-created route cannot submit before cycle 1.
    db.raw().prepare("UPDATE tasks SET metadata_json = json_set(metadata_json, '$.assignedAgentId', ?) WHERE id = ?")
      .run(lead.id, initialTask.id)

    // Back-date both so it's idle
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET last_heartbeat_at = '${backdatedIso()}',
              updated_at = '${backdatedIso()}'
      WHERE agent_id = ?
    `).run(lead.id)
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = '${backdatedIso()}',
              updated_at = '${backdatedIso()}'
      WHERE agent_id = ?
    `).run(lead.id)

    calls.length = 0
    ;(service as any).pendingAcks.clear()
    ;(service as any).pendingWakeTargets.clear()

    // First wake: should fire because it's the first time
    await (service as any).flushLeadWakeAsync(wsId, ['First event'])
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, 'first wake must fire')

    // Reset calls
    calls.length = 0

    // Second wake (immediately after): should be suppressed by cooldown (cooldown default is 30s)
    await (service as any).flushLeadWakeAsync(wsId, ['Second event'])
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'second wake immediately after must be blocked by cooldown')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('cooldown active: lead wake rate-limited')
      ),
      'cooldown suppression recorded'
    )

    // Let the cooldown pass with the original prompt still pending.
    ctx.mock.timers.tick(120_000)

    // Bypass cooldown by modifying last wake time to 40 seconds ago
    const key = `${wsId}::${lead.id}`
    ;(service as any).lastLeadWakeTimes.set(key, Date.now() - 40000)

    // Back-date both again so it's idle for the third wake
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET last_heartbeat_at = '${backdatedIso()}',
              updated_at = '${backdatedIso()}'
      WHERE agent_id = ?
    `).run(lead.id)
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = '${backdatedIso()}',
              updated_at = '${backdatedIso()}'
      WHERE agent_id = ?
    `).run(lead.id)

    // Third wake: the same pending cause must still be suppressed after the cooldown.
    await (service as any).flushLeadWakeAsync(wsId, ['Third event'])
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'third wake with same fingerprint must be suppressed')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('actionable state unchanged: wake suppressed by fingerprint')
      ),
      'fingerprint suppression recorded'
    )

    const checkIn = await service.withMcpSession('lead-dedupe-recipient', undefined, 'sess-lead-dedupe')
      .workspaceMyWork(wsId, lead.id, 10, { callerVerified: true })
    assert.equal(checkIn.ok, true, JSON.stringify(checkIn))
    assert.deepEqual(db.raw().prepare('SELECT state FROM lead_wake_cadence WHERE agent_id = ?').get(lead.id),
      { state: 'acknowledged' })
    ctx.mock.timers.tick(240_000)

    // Add a new task to change the fingerprint once the first prompt has been acknowledged.
    const anotherTask = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Another ready task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    db.raw().prepare("UPDATE tasks SET metadata_json = json_set(metadata_json, '$.assignedAgentId', ?) WHERE id = ?")
      .run(lead.id, anotherTask.id)
    ;(service as any).invalidateCaches(wsId)

    // Bypass cooldown again
    ;(service as any).lastLeadWakeTimes.set(key, Date.now() - 40000)

    // Clear pending acks so the wake is not blocked by duplicate tick rate limiting
    ;(service as any).pendingAcks.clear()
    ;(service as any).pendingWakeTargets.clear()

    // Back-date both again so it's idle for the fourth wake (tick updated them)
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET last_heartbeat_at = '${backdatedIso()}',
              updated_at = '${backdatedIso()}'
      WHERE agent_id = ?
    `).run(lead.id)
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = '${backdatedIso()}',
              updated_at = '${backdatedIso()}'
      WHERE agent_id = ?
    `).run(lead.id)

    // Fourth wake: fingerprint changed due to new task: should fire!
    await (service as any).flushLeadWakeAsync(wsId, ['Fourth event'])
    const decision = (service as any).leadWakeLastDecision.get(key)
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, `changed cause must wake the lead, decision ${JSON.stringify(decision)}`)

  } finally {
    await db.close()
  }
})

async function newServiceWithCapture(captureStdout: string) {
  return newServiceWithCaptures([captureStdout])
}

async function newServiceWithCaptures(captureStdouts: string[], family: 'claude' | 'codex' = 'claude') {
  const calls: string[][] = []
  let captureIndex = 0
  let pasted = false
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const record = recordingWakeRunner(calls, undefined, family)
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    tmuxDeliverySleeper: () => {},
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      if (args[0] === 'capture-pane' && !pasted) {
        calls.push([...args])
        const stdout = captureStdouts[Math.min(captureIndex, captureStdouts.length - 1)] || ''
        captureIndex++
        return { status: 0, stdout, stderr: '' }
      }
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        calls.push([...args])
        return { status: 0, stdout: `${family}\n`, stderr: '' }
      }
      if (args[0] === 'paste-buffer') pasted = true
      return record(args)
    }
  })
  providers.set(service, provider)
  return { db, service, calls }
}

test('automated wake is deferred while operator input is present in the pane', async () => {
  const { db, service, calls } = await newServiceWithCapture('agent idle\n> draft a reply to the operator')
  try {
    const wsId = 'ws-wig-userinput'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard user input', paths: ['/tmp/ws-wig-userinput'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-ui', win: 0, pane: 1 })
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'User-input assigned task')
    await tick()

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no paste-buffer injection while operator is typing')
    assert.equal(calls.filter((c) => c[0] === 'set-buffer').length, 0, 'no set-buffer while operator is typing')
    assert.ok(calls.some((c) => c[0] === 'capture-pane'), 'guard probes the pane before injecting')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('user_input_present')
      ),
      'deferred wake must record user_input_present skipped evidence'
    )
  } finally {
    await db.close()
  }
})

test('automated wake injects exactly once when the pane prompt is idle/empty', async () => {
  const { db, service, calls } = await newServiceWithCapture(claudeComposer(''))
  try {
    const wsId = 'ws-wig-idleprompt'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard idle prompt', paths: ['/tmp/ws-wig-idleprompt'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-idle', win: 0, pane: 1 })
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Idle-prompt assigned task')
    await tick()

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, 'an idle prompt still receives exactly one wake injection')
  } finally {
    await db.close()
  }
})

test('automated wake proceeds when a known Codex placeholder remains stable after re-check', async () => {
  const placeholderCapture = [
    'agent ready',
    '',
    '› Run /review on my current changes',
    '',
    '  gpt-5.5 high · ~/code/codorq',
    ''
  ].join('\n')
  const { db, service, calls } = await newServiceWithCaptures([
    placeholderCapture,
    placeholderCapture,
    placeholderCapture,
    placeholderCapture
  ], 'codex')
  try {
    const wsId = 'ws-wig-placeholder-stable'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard stable placeholder', paths: ['/tmp/ws-wig-placeholder-stable'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-placeholder', win: 0, pane: 1 }, ['dev'], 'codex')
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Stable-placeholder assigned task')
    await tick()

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, 'known placeholder should not block wake injection after re-check')
    assert.equal(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('user_input_present')
      ),
      false,
      'stable placeholders must not be recorded as protected user input'
    )
  } finally {
    await db.close()
  }
})

test('automated wake defers when a placeholder changes to custom input before injection', async () => {
  const placeholderCapture = 'agent ready\n› Implement {feature}\n  gpt-5.5 high · ~/code/codorq\n'
  const customCapture = 'agent ready\n› explain why the previous run failed\n  gpt-5.5 high · ~/code/codorq\n'
  // Delivery reads the pane three times before its first input probe; that probe must see the
  // placeholder and the delayed re-check the custom text.
  const { db, service, calls } = await newServiceWithCaptures([
    placeholderCapture,
    placeholderCapture,
    placeholderCapture,
    placeholderCapture,
    customCapture
  ])
  try {
    const wsId = 'ws-wig-placeholder-to-custom'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard placeholder changed', paths: ['/tmp/ws-wig-placeholder-to-custom'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-placeholder-custom', win: 0, pane: 1 })
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Placeholder-changed assigned task')
    await tick()

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'wake must not overwrite custom text typed after the first probe')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('user_input_present(first=placeholder,second=user_input)')
      ),
      'deferred wake must record the changed input state'
    )
  } finally {
    await db.close()
  }
})

test('automated wake proceeds when custom input is cleared by the delayed re-check', async () => {
  const customCapture = claudeComposer('half typed operator note')
  const idleCapture = claudeComposer('')
  const { db, service, calls } = await newServiceWithCaptures([
    customCapture,
    customCapture,
    idleCapture,
    idleCapture
  ])
  try {
    const wsId = 'ws-wig-custom-cleared'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard custom cleared', paths: ['/tmp/ws-wig-custom-cleared'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-custom-cleared', win: 0, pane: 1 })
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Custom-cleared assigned task')
    await tick()

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, 'wake can proceed once custom input is cleared before injection')
    assert.equal(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('user_input_present')
      ),
      false,
      'cleared custom input should not leave skipped wake evidence'
    )
  } finally {
    await db.close()
  }
})

test('automated wake is deferred while operator input sits in a TUI input box above the footer', async () => {
  const capture = [
    '✻ agent output',
    '╭──────────────────────────────────────╮',
    '│ > half-typed operator message        │',
    '╰──────────────────────────────────────╯',
    '  ? for shortcuts',
    ''
  ].join('\n')
  const { db, service, calls } = await newServiceWithCapture(capture)
  try {
    const wsId = 'ws-wig-tui-input'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard TUI input', paths: ['/tmp/ws-wig-tui-input'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-tui', win: 0, pane: 1 })
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'TUI-input assigned task')
    await tick()

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no paste-buffer injection while TUI input holds typed text')
    assert.equal(calls.filter((c) => c[0] === 'set-buffer').length, 0, 'no set-buffer while TUI input holds typed text')
    assert.ok(calls.some((c) => c[0] === 'capture-pane'), 'guard probes the pane before injecting')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('user_input_present')
      ),
      'deferred wake must record user_input_present skipped evidence'
    )
  } finally {
    await db.close()
  }
})

// Contract 49252d4d AC1-AC3, AC11. The idle scan derives candidates from one graph snapshot and
// the per-pane lock only serializes delivery, so an agent that claims work between selection and
// send used to be woken anyway. Live shape: pane %384 took a routine wake while its task was
// already qa_in_progress with a build and test suites running. Every other busy guard reads the
// pane transcript, which cannot see a claim, so these drive the durable state instead.

for (const shape of ['held-active', 'held-qa', 'held-masked', 'nonheld-active', 'nonheld-qa', 'nonheld-masked', 'held-plus-active', 'held-target'] as const) {
  test(`final routine wake occupancy respects explicit holds: ${shape}`, async () => {
    const { db, service, calls } = await newService()
    try {
      const wsId = `ws-wig-final-hold-${shape}`
      service.upsertWorkspace({ id: wsId, title: 'Final wake hold revalidation', paths: ['/tmp/ws-wig-final-hold'] })
      const dev = await registerBoundAgent(service, wsId, 'sess-final-hold', { name: 'tns-codorq-wig-final-hold', win: 0, pane: 19 }, ['dev', 'reviewer', 'qa'])
      // Drive the final delivery gate directly, without a queued creation wake racing it.
      const runtime = service as any
      runtime.maybeWakeAssignedAgentForTaskAsync = async () => {}
      runtime.maybeWakeRoleReadyAgentForTaskAsync = async () => {}
      const parked = createReadyAssignedTask(service, wsId, dev.id, 'Existing execution')
      await service.updateTaskAsync({ id: parked.id, status: 'in_progress', actorAgentId: dev.id })
      if (shape.endsWith('qa')) {
        for (const status of ['ready_for_review', 'review_in_progress', 'ready_for_qa', 'qa_in_progress'] as const) {
          await service.updateTaskAsync({ id: parked.id, status, actorAgentId: dev.id })
        }
      }
      if (shape.startsWith('held')) await service.updateTaskAsync({ id: parked.id, releaseExecution: 'hold', actorAgentId: dev.id })
      if (shape.endsWith('masked')) {
        db.raw().prepare("UPDATE tasks SET status = 'changes_required' WHERE id = ?").run(parked.id)
      }
      if (shape === 'held-plus-active') {
        const active = createReadyAssignedTask(service, wsId, dev.id, 'Real new active execution')
        await service.updateTaskAsync({ id: active.id, status: 'in_progress', actorAgentId: dev.id })
      }
      const selected = createReadyAssignedTask(service, wsId, dev.id, 'Independent selected work')
      if (shape === 'held-target') await service.updateTaskAsync({ id: selected.id, releaseExecution: 'hold', actorAgentId: dev.id })
      const before = await service.getTaskByIdAsync(parked.id)
      const selectedBefore = await service.getTaskByIdAsync(selected.id)
      const binding = (await service.listTerminalBindings(wsId)).find(row => row.agentId === dev.id)!
      calls.length = 0
      const result = await runtime.sendWakeToBindingAsync({
        workspaceId: wsId, agent: dev, binding, target: 'tns-codorq-wig-final-hold:0.19',
        taskId: selected.id, title: selected.title, reason: 'assigned_work'
      })
      const allowed = shape === 'held-active' || shape === 'held-qa' || shape === 'held-masked'
      assert.equal(result.ok, allowed, JSON.stringify(result))
      assert.equal(calls.filter(call => call[0] === 'paste-buffer').length, allowed ? 1 : 0)
      if (shape.startsWith('nonheld') || shape === 'held-plus-active') {
        assert.equal(result.reason, 'stale_selection_agent_now_occupied', 'real and masked nonheld executions still protect the pane')
      }
      if (shape === 'held-target') assert.equal(result.reason, 'release_task_held', 'a held selected task never becomes executable')
      assert.deepEqual(await service.getTaskByIdAsync(parked.id), before, 'delivery must not rewrite the parked claim, hold or execution history')
      assert.equal((await service.getTaskByIdAsync(selected.id))?.releaseExecution, selectedBefore?.releaseExecution)
    } finally { await db.close() }
  })
}

test('a routine wake is cancelled when the agent is already executing (the %384 qa_in_progress shape)', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-occupied'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard occupied', paths: ['/tmp/ws-wig-occupied'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-occupied', { name: 'tns-codorq-wig-o', win: 0, pane: 11 }, ['dev', 'reviewer', 'qa'])

    // The agent is mid-QA on one task, exactly as %384 was.
    const active = createReadyAssignedTask(service, wsId, dev.id, 'Active QA run')
    await service.updateTaskAsync({ id: active.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: active.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: active.id, status: 'review_in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: active.id, status: 'ready_for_qa', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: active.id, status: 'qa_in_progress', actorAgentId: dev.id })
    calls.length = 0

    // A second assigned task then arrives and the scheduler tries to wake the same pane.
    createReadyAssignedTask(service, wsId, dev.id, 'Second task while busy')
    await tick()
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    assert.equal(
      calls.filter((call) => call[0] === 'paste-buffer').length,
      0,
      'no wake text may be inserted while the durable record shows an active execution'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.includes('stale_selection_agent_now_occupied')
      ),
      'the cancellation is auditable with an explicit stale-selection reason'
    )
  } finally {
    await db.close()
  }
})

test('an active execution masked by a changes_required top-level status still cancels the wake', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-masked'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard masked', paths: ['/tmp/ws-wig-masked'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-masked', { name: 'tns-codorq-wig-m', win: 0, pane: 12 })

    // A blocking finding demotes the task under an agent that is still executing it, so the
    // top-level status lies about what the pane is doing. The execution record does not.
    const active = createReadyAssignedTask(service, wsId, dev.id, 'Run masked by finding routing')
    await service.updateTaskAsync({ id: active.id, status: 'in_progress', actorAgentId: dev.id })
    const rawDb = db.raw()
    rawDb.prepare("UPDATE tasks SET status = 'changes_required' WHERE id = ?").run(active.id)
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Second task during masked run')
    await tick()
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    assert.equal(
      calls.filter((call) => call[0] === 'paste-buffer').length,
      0,
      'a finding overlay must not hide the active execution run from the delivery gate'
    )
  } finally {
    await db.close()
  }
})

// Task 28a5152e, live 2026-10-09 16:24:47: cx-codorq-theta was refused a ready smoke wake as
// "in_progress on cde17e88, masked by top-level status". cde17e88 was blocked by theta itself through
// task_update, which closes the run without restamping execution.lastTransition, so the historical
// claim outlived it. This drives that real path rather than replaying metadata.
test('a task its executor moved to blocked no longer occupies that executor (the cde17e88 shape)', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-blocked-history'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard blocked history', paths: ['/tmp/ws-wig-blocked-history'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-blocked', { name: 'tns-codorq-wig-b', win: 0, pane: 15 })

    const parked = createReadyAssignedTask(service, wsId, dev.id, 'Planning summary the executor could not start')
    await service.updateTaskAsync({ id: parked.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({
      id: parked.id,
      status: 'blocked',
      actorAgentId: dev.id,
      metadata: { blockedReason: 'Awaiting lead decomposition; no implementation started.' }
    })
    const blocked = await service.getTaskByIdAsync(parked.id)
    assert.equal(blocked?.status, 'blocked')
    assert.equal((blocked?.metadata?.execution as any)?.lastTransition?.to, 'in_progress',
      'precondition: the blocked transition leaves the historical in_progress stamp in place')
    assert.equal(await (service as any).readAgentActiveExecutionAsync(wsId, dev.id), null)
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Ready smoke for the now-idle executor')
    await tick()
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1,
      'the blocked executor is idle and receives exactly one wake')
    assert.ok(!schedulerRows(service, wsId).some((row) =>
      typeof row.message === 'string' && row.message.includes('stale_selection_agent_now_occupied')
    ), 'no stale-selection refusal is recorded for an executor holding no open run')
  } finally {
    await db.close()
  }
})

// The other two refusals in the same live scan: a task returned to ready_for_qa still carrying
// another agent's qa_in_progress run (7fa1c0fe), and a finding demotion that handed a reviewer's
// review_in_progress run to a replacement fix agent (ce7aa6df). Neither assignee executes that run.
for (const [label, status, runActor, runTo] of [
  ['returned to ready_for_qa after another agent\'s QA run', 'ready_for_qa', 'codex-codorq-runtime-368', 'qa_in_progress'],
  ['demoted under another agent\'s review run', 'changes_required', 'codex-codorq-runtime-369', 'review_in_progress']
] as const) {
  test(`a task ${label} does not occupy its new assignee`, async () => {
    const { db, service } = await newService()
    try {
      const wsId = `ws-wig-foreign-run-${status}`
      service.upsertWorkspace({ id: wsId, title: 'Wake guard foreign run', paths: [`/tmp/${wsId}`] })
      const agent = await registerBoundAgent(service, wsId, `sess-foreign-${status}`, { name: `tns-codorq-wig-f-${status}`, win: 0, pane: 16 }, ['dev', 'qa'])
      const row = createReadyAssignedTask(service, wsId, agent.id, 'Historical foreign run')
      db.raw().prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run(status, JSON.stringify({
        workspaceId: wsId,
        assignedAgentId: agent.id,
        execution: {
          inProgressSince: '2026-10-03T18:54:59.535Z',
          lastTransition: { at: '2026-10-03T18:55:27.533Z', from: 'ready_for_review', to: runTo, actorAgentId: runActor }
        }
      }), row.id)
      ;(service as any).invalidateCaches(wsId)

      assert.equal(await (service as any).readAgentActiveExecutionAsync(wsId, agent.id), null)
    } finally {
      await db.close()
    }
  })
}

for (const status of ['tested', 'done', 'cancelled'] as const) {
  for (const busy of status === 'tested' ? [false, true] : [false]) {
    test(`a ${status} task with historical QA execution ${busy ? 'still protects a visibly busy pane' : "does not suppress its owner's routine wake"}`, async () => {
      const { db, service, calls } = await newService(busy ? {
        tmuxRunner: (args) => {
          calls.push([...args])
          return { status: 0, stdout: args[0] === 'capture-pane'
            ? '• Working (3m 10s · esc to interrupt)\n\n› \n'
            : '', stderr: '' }
        }
      } : {})
      try {
        const wsId = `ws-wig-completed-${status}`
        service.upsertWorkspace({ id: wsId, title: 'Completed execution wake', paths: [`/tmp/${wsId}`] })
        const lead = await registerBoundAgent(service, wsId, `sess-${status}`, { name: `tns-codorq-wig-${status}`, win: 0, pane: 14 }, ['lead', 'dev'])
        await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
        const finished = service.createTask({
          listId: `work::workspace-${wsId}`,
          title: 'Recorded b06f0e74 QA handoff',
          status: 'draft',
          actorAgent: 'human',
          metadata: { workspaceId: wsId }
        })
        // Replay the recorded tested/lead381/QA387 shape without production writes or
        // synthesizing a later transition that would hide the defect.
        const historicalMetadata = {
          workspaceId: wsId,
          assignedAgentId: lead.id,
          lastQaAgentId: 'codex-codorq-runtime-387',
          acceptedCandidate: { acceptedAt: '2026-10-07T18:57:37.695Z' },
          execution: {
            inProgressSince: '2026-10-07T18:48:33.044Z',
            lastTransition: {
              at: '2026-10-07T18:56:05.457Z',
              from: 'ready_for_qa',
              to: 'qa_in_progress',
              actorAgentId: 'codex-codorq-runtime-387',
              actorFamily: 'codex',
              model: 'gpt-6-luna'
            }
          }
        }
        db.raw().prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?')
          .run(status, JSON.stringify(historicalMetadata), finished.id)
        ;(service as any).invalidateCaches(wsId)
        await tick()
        calls.length = 0

        assert.equal(await (service as any).readAgentActiveExecutionAsync(wsId, lead.id), null)
        const currentLead = await service.getAgentInstanceByIdAsync(lead.id)
        assert.equal(currentLead?.isLead, true)
        const binding = (await service.listTerminalBindings(wsId)).find((entry) => entry.agentId === lead.id)!
        const result = await (service as any).sendWakeToBindingAsync({
          workspaceId: wsId,
          agent: currentLead,
          binding,
          target: `tns-codorq-wig-${status}:0.14`,
          taskId: finished.id,
          title: 'Routine lead check-in after completed QA',
          reason: 'idle_tick',
          prompt: VERBOSE_AUTOMATED_WAKE_PROMPT
        })

        assert.equal(result.ok, !busy, JSON.stringify(result))
        if (busy) assert.equal(result.reason, 'target_busy_agent_work_visible')
        assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, busy ? 0 : 1,
          'completed QA history must not mute an idle integration owner or permit busy-pane insertion')
        const after = await service.getTaskByIdAsync(finished.id)
        assert.equal(after?.status, status)
        assert.deepEqual(after?.metadata?.execution, historicalMetadata.execution,
          'classification must preserve historical execution evidence')
      } finally {
        await db.close()
      }
    })
  }
}

test('an idle agent with no active execution is still woken promptly', async () => {
  // Negative control. The gate above must not become a blanket mute: without this, every
  // assertion in this block would pass on a runtime that simply stopped waking anyone.
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-notoccupied'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard idle', paths: ['/tmp/ws-wig-notoccupied'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-idle', { name: 'tns-codorq-wig-i', win: 0, pane: 13 })

    // A finished task must not count as occupation.
    const finished = createReadyAssignedTask(service, wsId, dev.id, 'Finished earlier')
    await service.updateTaskAsync({ id: finished.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: finished.id, status: 'ready_for_review', actorAgentId: dev.id })
    calls.length = 0

    createReadyAssignedTask(service, wsId, dev.id, 'Fresh work for an idle agent')
    await tick()

    assert.equal(
      calls.filter((call) => call[0] === 'paste-buffer').length,
      1,
      'an agent holding nothing active is still woken exactly once'
    )
  } finally {
    await db.close()
  }
})

// AC5's fourth scenario and the evidence AC3 was missing. The durable re-read added by this
// task does not by itself close the concurrency window: a wake delivery does not move the
// target task into an active status, so a second tick arriving before the agent has actually
// claimed re-reads the record, still sees an idle agent and passes the new gate. What holds
// the window is the per-binding wakeDispatchLocks wrapper plus the pendingAcks /
// pendingWakeTargets reservation. Nothing pinned that, so nothing would notice if it broke.
test('two concurrent idle-wake ticks inject once, not twice', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-concurrent-ticks'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard concurrent ticks', paths: ['/tmp/ws-wig-concurrent-ticks'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev', { name: 'tns-codorq-wig-ct', win: 0, pane: 5 })

    // Created draft, then promoted by raw update: the creation path would fire its own assigned
    // wake, take the reservation first and suppress BOTH ticks, which would make the assertion
    // below pass for the wrong reason.
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Concurrent tick task',
      status: 'draft',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready' WHERE id = ?").run(task.id)
    ;(service as any).invalidateCaches(wsId)
    await tick()
    calls.length = 0

    await Promise.all([
      (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId),
      (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    ])
    await tick()

    const pastes = calls.filter((call) => call[0] === 'paste-buffer')
    assert.equal(pastes.length, 1, 'two simultaneous ticks selecting the same idle agent must inject exactly once')
  } finally {
    await db.close()
  }
})

// Finding fa6291ab. The occupation gate added by this task must never apply to a protective
// wake, and the resume nudge is the case that slipped through: it carries none of the three
// bypass flags, so a flag-only exemption list classified it routine. A context-stalled agent is
// stalled mid-turn on work it still holds, so the durable re-read finds that very task and
// cancels the nudge -- leaving a compacted pane that is never resumed, with the recovery path
// believing it acted. The other new tests all exercise routine wakes; none would catch this.
test('protective context-recovery wakes are exempt from the occupation gate, including the flagless resume nudge', async () => {
  const { db, service } = await newService()
  try {
    const isRoutine = (input: Record<string, unknown>) => (service as any).isRoutineWakeDelivery(input)

    // The exact argument shape of the post-compact resume nudge call site: no flags at all.
    assert.equal(
      isRoutine({ taskId: 'context-stall-recovery:agent-1', reason: 'context_stall_resume' }),
      false,
      'the resume nudge must not be treated as a routine wake'
    )
    // Its siblings, by taskId prefix rather than by flag.
    assert.equal(isRoutine({ taskId: 'context-clear:agent-1', reason: 'context_stall_clear' }), false)
    assert.equal(isRoutine({ taskId: 'context-compact:agent-1', reason: 'context_stall_compact' }), false)
    assert.equal(isRoutine({ taskId: 'context-lifecycle:cycle-1', reason: 'context_lifecycle_compact' }), false)
    assert.equal(isRoutine({ taskId: 'operator-prompt', reason: 'operator' }), false)

    // ...and the gate still applies to everything it is supposed to, or the exemption would be
    // a hole rather than a carve-out.
    assert.equal(isRoutine({ taskId: 'task-1', reason: 'assigned_work' }), true)
    assert.equal(isRoutine({ taskId: 'task-1', reason: 'role_ready' }), true)
  } finally {
    await db.close()
  }
})

// Task 1d517aed AC1, the recording half. A wake that reaches the pane must be recorded as
// INSERTED, not as submitted: send-keys returning zero says the characters arrived and nothing
// about whether the agent's turn started. Before this, a delivered-but-never-submitted wake was
// indistinguishable from a worked one, so the scheduler kept re-selecting the same pane.
test('a Claude wake with a newly observed turn is recorded as verified on the task', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-wig-submission-record'
    service.upsertWorkspace({ id: wsId, title: 'Wake submission record', paths: ['/tmp/ws-wig-submission-record'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-sub', { name: 'tns-codorq-wig-sub', win: 0, pane: 9 })

    // Draft then promoted by raw update, for the same reason the concurrent-tick test does it:
    // the creation path would fire its own wake and take the reservation first.
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Submission record task',
      status: 'draft',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready' WHERE id = ?").run(task.id)
    ;(service as any).invalidateCaches(wsId)
    await tick()
    calls.length = 0

    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    await tick()

    // Guard against asserting on a delivery that never happened: without a real paste the
    // absence of a record would "pass" for the wrong reason.
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1, 'the wake was delivered')

    const after = await service.getTaskByIdAsync(task.id)
    const record = after?.metadata?.wakeSubmission as Record<string, unknown> | undefined
    assert.ok(record, 'a delivered wake leaves a durable submission record on the task row')
    assert.equal(record!.state, 'verified', 'the new turn in the fixture confirms submission')
    assert.equal(record!.agentId, dev.id)
    assert.match(record!.prompt as string, /^codorq-wake:/, 'the durable record keeps the exact terminal prompt, not the task title')
    assert.notEqual(record!.prompt, task.title)
    assert.equal(typeof record!.verifiedAt, 'string')
    assert.ok(typeof record!.fingerprint === 'string' && (record!.fingerprint as string).length > 0)
    assert.ok(typeof record!.insertedAt === 'string')
  } finally {
    await db.close()
  }
})

async function seedInsertedWake(service: MemoryService, dev: Awaited<ReturnType<typeof registerBoundAgent>>, workspaceId: string, taskId: string) {
  const binding = (await service.listTerminalBindings(workspaceId)).find(row => row.agentId === dev.id)!
  const target = `${binding.tmuxSessionName}:${binding.tmuxWindowIndex}.${binding.tmuxPaneIndex}`
  assert.equal(await (service as any).recordWakeInsertedAsync({
    workspaceId, agent: dev, binding, target, taskId, prompt: AUTOMATED_WAKE_PROMPT
  }), true)
}

// Task 1d517aed AC1, the verification half. An inserted wake becomes `verified` only on evidence
// the turn actually started, and the idle tick is where that evidence is folded in.
test('a claim on the woken task promotes its wake record from inserted to verified', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-wig-verify-claim'
    service.upsertWorkspace({ id: wsId, title: 'Wake verify claim', paths: ['/tmp/ws-wig-verify-claim'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-vc', { name: 'tns-codorq-wig-vc', win: 0, pane: 11 })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Verify claim task',
      status: 'draft',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready' WHERE id = ?").run(task.id)
    ;(service as any).invalidateCaches(wsId)
    await tick()

    await seedInsertedWake(service, dev, wsId, task.id)
    const inserted = (await service.getTaskByIdAsync(task.id))?.metadata?.wakeSubmission as any
    assert.equal(inserted?.state, 'inserted', 'baseline: the wake is recorded but unverified')

    // The agent claims it. That is the strongest available evidence the wake was submitted.
    db.raw().prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(task.id)
    ;(service as any).invalidateCaches(wsId)
    await (service as any).foldWakeSubmissionEvidenceAsync(wsId, { tasks: [(await service.getTaskByIdAsync(task.id))!] })

    const after = (await service.getTaskByIdAsync(task.id))?.metadata?.wakeSubmission as any
    assert.equal(after?.state, 'verified', 'a claim verifies the submission')
    assert.ok(typeof after?.verifiedAt === 'string', 'and stamps when it was verified')
    assert.equal(after?.fingerprint, inserted?.fingerprint, 'still the same attempt, not a new record')
  } finally {
    await db.close()
  }
})

// The rule that stops a wake being credited by something that happened before it was sent.
test('execution evidence older than the insertion does not verify the wake', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-wig-verify-stale'
    service.upsertWorkspace({ id: wsId, title: 'Wake verify stale', paths: ['/tmp/ws-wig-verify-stale'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-vs', { name: 'tns-codorq-wig-vs', win: 0, pane: 13 })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Verify stale task',
      status: 'draft',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        // A previous turn's work evidence, long before any wake we are about to send.
        lastActionAt: '2020-01-01T00:00:00.000Z'
      }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready' WHERE id = ?").run(task.id)
    ;(service as any).invalidateCaches(wsId)
    await tick()

    await seedInsertedWake(service, dev, wsId, task.id)
    await (service as any).foldWakeSubmissionEvidenceAsync(wsId, { tasks: [(await service.getTaskByIdAsync(task.id))!] })

    const after = (await service.getTaskByIdAsync(task.id))?.metadata?.wakeSubmission as any
    assert.equal(after?.state, 'inserted', 'pre-insertion evidence is the previous turn and must not verify')
    assert.equal(after?.verifiedAt, undefined)
  } finally {
    await db.close()
  }
})

// Task 1d517aed AC2/AC5. This reaches the scheduler wiring rather than only the pure decision
// helper: after the acknowledgement window, an unchanged idle composer gets exactly one C-m and
// the durable state blocks every later tick from sending another.
test('an in-progress task gets one delayed owned Enter only after the acknowledgement window', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let pane = '$ \n'
  let promptForPane = ''
  const keyCalls: string[][] = []
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'list-panes') return { status: 0,
      stdout: `${namespacedPaneId(17)}\ttns-codorq-wig-ro\t0\t17\t\t\tclaude\t${process.pid}\t0\n`, stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) {
      return { status: 0, stdout: '0', stderr: '' }
    }
    if (args[0] === 'send-keys') {
      keyCalls.push([...args])
      if (args.includes('C-m')) pane = claudeComposer('', `> ${promptForPane}\n✻ Working…`)
    }
    return args[0] === 'capture-pane'
      ? { status: 0, stdout: pane, stderr: '' }
      : { status: 0, stdout: '', stderr: '' }
  }
  const { db, service, calls } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-wig-redrive-once'
    service.upsertWorkspace({ id: wsId, title: 'Wake redrive once', paths: ['/tmp/ws-wig-redrive-once'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-ro', { name: 'tns-codorq-wig-ro', win: 0, pane: 17 })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Redrive unchanged composer',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.updateTaskAsync({ id: task.id, actorAgentId: dev.id, status: 'in_progress' })
    await tick()
    t.mock.timers.tick(1)
    const binding = (await service.listTerminalBindings(wsId)).find((entry) => entry.agentId === dev.id)!
    const prompt = 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'
    promptForPane = prompt
    const inserted = {
      state: 'inserted', submissionAttemptId: 'attempt-in-progress-redrive', taskStatus: 'in_progress',
      agentId: dev.id, bindingId: binding.id, sessionId: 'sess-dev-ro', target: 'tns-codorq-wig-ro:0.17', prompt,
      fingerprint: `${binding.id.length}:${binding.id}::${prompt.length}:${prompt}`, insertedAt: new Date().toISOString()
    }
    pane = claudeComposer(inserted.prompt)
    const beforeInsertRecord = (await service.getTaskByIdAsync(task.id))!
    await (service as any).writeSchedulerTaskStateAsync(wsId, beforeInsertRecord, {
      metadata: { ...beforeInsertRecord.metadata, wakeSubmission: inserted }, eventReason: 'test_inserted_wake'
    })
    calls.length = 0

    const current = (await service.getTaskByIdAsync(task.id))!
    const currentRecord = current.metadata?.wakeSubmission
    assert.ok(currentRecord)
    await (service as any).foldWakeSubmissionEvidenceAsync(wsId, { tasks: [current] })
    assert.equal(((await service.getTaskByIdAsync(task.id))?.metadata?.wakeSubmission as any)?.state, 'inserted',
      'the pre-existing in-progress status does not verify this new attempt before the delay')
    t.mock.timers.tick(wakeSubmission.WAKE_ACK_WINDOW_MS + 1)
    await service.heartbeatRuntimeSessionAsync({ agentId: dev.id, sessionId: 'sess-dev-ro' })
    const redrivenTask = (await service.getTaskByIdAsync(task.id))!
    assert.equal(wakeSubmission.wakeMatchesAssignment(redrivenTask.metadata, redrivenTask.status,
      redrivenTask.metadata?.wakeSubmission as any, true), true,
      `attempt remains owned after its delay: ${JSON.stringify({ status: redrivenTask.status, metadata: redrivenTask.metadata })}`)
    assert.ok(Date.now() - Date.parse((redrivenTask.metadata?.wakeSubmission as any).insertedAt) >= wakeSubmission.WAKE_ACK_WINDOW_MS,
      'the acknowledgement delay elapsed')
    assert.equal(await (service as any).isTaskReleaseEligibleForNewClaimAsync(task.id), true, 'task release remains eligible')
    await (service as any).foldWakeSubmissionEvidenceAsync(wsId, { tasks: [redrivenTask] })

    const after = (await service.getTaskByIdAsync(task.id))?.metadata?.wakeSubmission as any
    assert.equal(keyCalls.filter((call) => call[0] === 'send-keys' && call.includes('C-m')).length, 1, `one Enter-only redrive; ${JSON.stringify(after)}`)
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0, 'redrive never pastes the prompt a second time')
    assert.equal(after?.state, 'verified')
    assert.equal(after?.verification, 'delayed_enter_turn_onset')
    assert.equal(after?.submissionAttemptId, 'attempt-in-progress-redrive')
    assert.ok(after?.redrivenAt)
  } finally {
    await db.close()
  }
})

// AC3/AC4: a changed composer is a terminal refusal, so a later scheduler pass cannot submit
// text which may now belong to an operator.
test('a changed composer refuses redrive and permanently latches the inserted wake stale', async () => {
  let pane = '$ \n'
  const runner: TmuxRunner = (args) => args[0] === 'capture-pane'
    ? { status: 0, stdout: pane, stderr: '' }
    : { status: 0, stdout: '', stderr: '' }
  const { db, service, calls } = await newService({ tmuxRunner: runner })
  try {
    const wsId = 'ws-wig-redrive-refuse'
    service.upsertWorkspace({ id: wsId, title: 'Wake redrive refusal', paths: ['/tmp/ws-wig-redrive-refuse'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-dev-rr', { name: 'tns-codorq-wig-rr', win: 0, pane: 19 })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Redrive must refuse changed composer',
      status: 'draft',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare("UPDATE tasks SET status = 'ready' WHERE id = ?").run(task.id)
    ;(service as any).invalidateCaches(wsId)
    await tick()
    const binding = (await service.listTerminalBindings(wsId)).find((entry) => entry.agentId === dev.id)!
    const prompt = 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'
    const inserted = {
      state: 'inserted', agentId: dev.id, bindingId: binding.id, target: 'tns-codorq-wig-rr:0.19', prompt,
      fingerprint: `${binding.id.length}:${binding.id}::${prompt.length}:${prompt}`, insertedAt: backdatedIso(60_000)
    }
    pane = claudeComposer(`${inserted.prompt} and also rebase main`)
    await service.updateTaskAsync({
      id: task.id, metadata: { ...(await service.getTaskByIdAsync(task.id))!.metadata, wakeSubmission: inserted }
    })
    calls.length = 0

    const current = (await service.getTaskByIdAsync(task.id))!
    const currentRecord = current.metadata?.wakeSubmission
    assert.ok(currentRecord)
    await (service as any).maybeRedriveWakeSubmissionAsync(wsId, current, currentRecord)

    assert.equal(calls.filter((call) => call[0] === 'send-keys' && call.includes('C-m')).length, 0)
    const after = (await service.getTaskByIdAsync(task.id))?.metadata?.wakeSubmission as any
    assert.equal(after?.state, 'stale')
    assert.equal(after?.redriveRefusal, 'user_input_present')
  } finally {
    await db.close()
  }
})
