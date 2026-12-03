process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { CONTEXT_STALL_RESUME_PROMPT } from '../src/core/context-stall-recovery.js'
import { agentIdsHoldingRecoverableWorkFromGraph } from '../src/core/scheduler-wake.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { createClaudeComposerState } from './support/pane-capture-stub.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'op')

// The unit suite drives evaluateAndRecoverContextStallsAsync with hand-built deps, so it can only
// prove the decision function. The live QA gate (20284a83) failed on the orchestration around it,
// which no test reached: nothing exercised the real scheduler entry point with a real pane shape,
// real terminal-binding delivery and the real service-provided deps. This suite closes that gap by
// driving the scheduler tick itself and asserting on the keystrokes that actually reach the pane.
//
// The compact lifecycle case drives runIdleWakeTick, the exact method the production timer calls,
// so pending-ack checking, binding rehydration, the pre-stale heartbeat pass and the per-workspace
// error boundary are all in the path under test (finding 4074908f). The narrower cases drive
// maybeWakeIdleAgentsForWorkspaceAsync directly to keep their failure signal on the recovery seam.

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

const WS = 'ws-stall-wiring'
const PANE = { name: 'tns-codorq-stall', win: 0, pane: 1 }
// Keyed by the pane harness runner so a restarted service over the same pane sees the same provider.
const providers = new WeakMap<TmuxRunner, ReturnType<typeof providerProcessFixture>>()
const serviceProviders = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

// Transcribed from a live Claude pane (tmux capture-pane -t %1634 -p), the same pane the natural
// hard-wall observation was recorded on. Only the transcript above the footer is abbreviated; the
// footer block and the tool-result rows are verbatim, including the `⎿` marker the detector keys on.
const LIVE_FOOTER = [
  '✻ Cogitated for 13m 31s',
  '                      ✘ Auto-update failed · Run claude doctor',
  '───────────────────────────────────────────────────────────────',
  '❯ ',
  '───────────────────────────────────────────────────────────────',
  '   [Opus 5] 📁 codorq | 🌿 main ~1',
  '   ███████░░░ 77% | 154K/200K | ⏱️ 1427m 46s',
  '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'
]

const WALL_PANE = [
  '  ⎿  $ git log --oneline -1 main',
  '     fb1bd34 fix(runtime): reserve bindings-replaced for the irreversible status',
  '',
  '  ⎿  Context limit reached · /compact or /clear to continue',
  ...LIVE_FOOTER
].join('\n')

const COMPACTING_PANE = [
  '✳ Compacting conversation… (esc to interrupt · ctrl+t to hide todos)',
  ...LIVE_FOOTER
].join('\n')

const COMPACTED_PANE = ['  ⎿  Compacted (ctrl+o to see full summary)', ...LIVE_FOOTER].join('\n')

// What a real pane in this deployment actually shows after a compaction: the operator's PreCompact
// hook and the re-injection Claude performs both print their own tool-result rows directly under
// the completion marker. Nothing there is a resumed turn, so the continuation still owes this pane
// a nudge — a rule that reads "any output below the marker" as evidence makes `compacted`
// unreachable in production and silently disables the whole recovery.
const COMPACTED_PANE_WITH_HOOK_OUTPUT = [
  '  ⎿  Compacted (ctrl+o to see full summary)',
  `  ⎿  PreCompact [${macHome}/work/codorq/scripts/hooks/claude-precompact.sh] completed successfully`,
  '  ⎿  Read CLAUDE.md (128 lines)',
  '  ⎿  Skills restored: codorq-mcp, codorq-worker',
  ...LIVE_FOOTER
].join('\n')

const HEALTHY_PANE = ['  ⎿  wrote 42 lines to src/core/service.ts', ...LIVE_FOOTER].join('\n')

// The prompt row inside the footer, 0-indexed, which is where a real idle pane parks its cursor.
function cursorRowOf(paneText: string): number {
  return paneText.split('\n').findIndex((line) => line.trim() === '❯')
}

interface PaneHarness {
  runner: TmuxRunner
  setPane(text: string): void
  // Text delivered into the pane, in order: the recovery drives /compact and later one nudge.
  delivered: string[]
}

function paneHarness(initial: string): PaneHarness {
  let paneText = initial
  const delivered: string[] = []
  const buffers = new Map<string, string>()
  // sendTextToTargetWithEnterVerification requires the post-Enter capture to differ from the
  // post-paste capture (isInjectedPromptSubmissionAcknowledged: capture.text !== insertionCapture.text)
  // before it will call a delivery submitted. A capture-pane that always returns the same static
  // paneText can never satisfy that, so every delivery through this harness reported
  // prompt_unsubmitted regardless of scenario -- the isolated single-cycle test above never
  // noticed because it only asserts on delivered keystrokes, not on the send result (task e24975ba).
  // Emulate what a live Claude pane shows: the pasted prompt in its composer, then a started turn
  // once Enter is pressed (tests/support/pane-capture-stub.ts; task 4965d4c5).
  const composer = createClaudeComposerState()

  const runner: TmuxRunner = (args) => {
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
    switch (args[0]) {
      case 'capture-pane':
        return ok(composer.render(paneText))
      case 'display-message': {
        const format = args[args.length - 1]
        if (format.includes('cursor_y')) return ok(String(cursorRowOf(paneText)))
        if (format.includes('pane_current_command')) return ok('claude')
        if (format.includes('pane_id')) return ok(`%${PANE.pane}`)
        if (format.includes('pane_in_mode')) return ok('0')
        return ok('')
      }
      case 'list-panes':
        return ok(`%${PANE.pane}\t${PANE.name}\t${PANE.win}\t${PANE.pane}\tpane-title\t/tmp\tnode`)
      case 'set-buffer': {
        const bufferName = args[2]
        buffers.set(bufferName, args[args.length - 1])
        return ok()
      }
      case 'paste-buffer': {
        const bufferName = args[args.indexOf('-b') + 1]
        const text = buffers.get(bufferName)
        if (text) {
          delivered.push(text)
          composer.paste(text)
        }
        return ok()
      }
      case 'send-keys': {
        // Literal text can also arrive as send-keys; Enter alone is submission, not content.
        const literal = args.slice(1).filter((arg) => !arg.startsWith('-') && arg !== args[args.indexOf('-t') + 1]) // the target, coordinate or pane id
        const text = literal.filter((arg) => arg !== 'Enter' && arg !== 'C-u' && arg !== 'Escape').join(' ')
        if (text.trim()) delivered.push(text)
        if (literal.includes('C-m') || literal.includes('Enter')) composer.submit()
        return ok()
      }
      default:
        return ok()
    }
  }

  return { runner, setPane: (text) => { paneText = text; composer.reset() }, delivered }
}

async function newService(runner: TmuxRunner, existingDb?: Awaited<ReturnType<typeof createTestMemoryDb>>) {
  const db = existingDb ?? await createTestMemoryDb()
  const provider = providers.get(runner) ?? providerProcessFixture()
  providers.set(runner, provider)
  // The tick swallows every failure into runtimeLogger.warn; without it a broken seam is
  // indistinguishable from a deliberate decline, which is exactly what hid this bug in production.
  const warnings: Array<{ event: string; data?: Record<string, unknown> }> = []
  const runtimeLogger = {
    debug: () => {},
    info: () => {},
    warn: (_component: string, event: string, data?: Record<string, unknown>) => { warnings.push({ event, data }) },
    error: (_component: string, event: string, data?: Record<string, unknown>) => { warnings.push({ event, data }) }
  }
  const service = new MemoryService(db, {
    runtimeLogger,
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    // The suite counts delivered keystrokes, so the only ticks that may run are the ones it drives.
    backgroundTimersDisabled: true,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.merge(args, runner(args))
  })
  serviceProviders.set(service, provider)
  service.upsertWorkspace({ id: WS, title: 'Context stall wiring', paths: ['/tmp/ws-stall-wiring'] })
  return { db, service, warnings }
}

async function boundAgent(service: MemoryService, sessionId: string, roles: string[] = ['dev']) {
  const agent = await service.registerAgentInstance({
    workspaceId: WS, family: 'claude', roles, sessionId
  })
  serviceProviders.get(service)?.declare({ id: namespacedPaneId(PANE.pane), session: PANE.name, window: PANE.win, index: PANE.pane, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId: WS,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: PANE.name,
    primaryWindowIndex: PANE.win,
    primaryPaneId: namespacedPaneId(PANE.pane)
  })
  const binding = await service.createTerminalBinding({
    workspaceId: WS,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: PANE.name,
    tmuxWindowIndex: PANE.win,
    tmuxPaneIndex: PANE.pane
  })
  return { agent, binding }
}

// A peer with no terminal binding: it can own a stage, but it is never a candidate for recovery
// itself, so it cannot mask which agent the stall path actually rescued.
function peerAgent(service: MemoryService, sessionId: string, roles: string[]) {
  return service.registerAgentInstance({ workspaceId: WS, family: 'claude', roles, sessionId })
}

// in_progress + assignedAgentId is the shape occupiedAgentIdsFromGraph reads, and it is the exact
// state the pane was in when the natural wall was observed.
async function inFlightTask(service: MemoryService, agentId: string) {
  const task = service.createTask({
    listId: `work::workspace-${WS}`,
    title: 'In-flight work a stall would strand',
    status: 'ready',
    actorAgent: 'human',
    metadata: {
      workspaceId: WS,
      requiredRoles: ['dev'],
      assignedAgentId: agentId,
      acceptanceCriteria: ['AC'],
      testPlan: ['TP']
    }
  })
  await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: agentId })
  return task
}

// The %2889 shape (task c89926ca): the agent finished its task and handed it to the reviewer, so
// nothing of its own is in_progress any more. It is still the agent that has to answer the review
// outcome, and its pane is the one the wall makes permanently unwakeable.
async function handedOffTask(service: MemoryService, implementerAgentId: string, reviewerAgentId: string) {
  const task = service.createTask({
    listId: `work::workspace-${WS}`,
    title: 'Work handed to review while the implementer still holds the pane',
    status: 'ready',
    actorAgent: 'human',
    metadata: {
      workspaceId: WS,
      requiredRoles: ['dev'],
      assignedAgentId: implementerAgentId,
      acceptanceCriteria: ['AC'],
      testPlan: ['TP']
    }
  })
  await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: implementerAgentId })
  const handed = await service.updateTaskAsync({
    id: task.id,
    status: 'ready_for_review',
    actorAgentId: implementerAgentId,
    metadata: { requiredRoles: ['reviewer'], assignedAgentId: reviewerAgentId }
  })
  // The gate can only find the implementer through the stage history the real transition writes.
  assert.strictEqual(
    (handed as any)?.metadata?.lastImplementerAgentId,
    implementerAgentId,
    'setup: the handoff must record which agent implemented the task'
  )
  return task
}

const wakeTick = (service: MemoryService) => (service as any).maybeWakeIdleAgentsForWorkspaceAsync(WS)
// The production timer's callback, verbatim: setInterval(() => void this.runIdleWakeTick(), idleMs).
const scheduledTick = (service: MemoryService) => (service as any).runIdleWakeTick()

const compactCommands = (delivered: string[]) => delivered.filter((text) => text.trim() === '/compact')
// Matched against the recovery prompt itself, so unrelated wakes on the same pane cannot be
// miscounted as the continuation — the full tick can deliver other prompts too.
const nudges = (delivered: string[]) => delivered.filter((text) => text.includes(CONTEXT_STALL_RESUME_PROMPT))

test('one watchdog cycle drives /compact into a real hard-wall pane through the live seam', async () => {
  const pane = paneHarness(WALL_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const { agent } = await boundAgent(service, 'sess-wall')
    await inFlightTask(service, agent.id)
    pane.delivered.length = 0

    await wakeTick(service)

    assert.deepStrictEqual(
      compactCommands(pane.delivered),
      ['/compact'],
      'the real scheduler entry point must deliver exactly one /compact at the wall'
    )
  } finally {
    await db.close()
  }
})

test('no continuation is sent while compaction is in progress, and exactly one after it completes', async () => {
  const pane = paneHarness(WALL_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const { agent } = await boundAgent(service, 'sess-lifecycle')
    await inFlightTask(service, agent.id)
    pane.delivered.length = 0

    await scheduledTick(service)
    assert.strictEqual(compactCommands(pane.delivered).length, 1, 'setup: the compact must be driven first')

    // Claude accepted /compact and is now working for ~2 minutes. The wall is gone but the session
    // cannot accept a prompt yet: spending the single continuation here loses it (finding 2236db7e).
    pane.setPane(COMPACTING_PANE)
    pane.delivered.length = 0
    await scheduledTick(service)
    assert.deepStrictEqual(nudges(pane.delivered), [], 'a compacting pane must not be nudged')

    pane.setPane(COMPACTED_PANE)
    pane.delivered.length = 0
    await scheduledTick(service)
    assert.strictEqual(nudges(pane.delivered).length, 1, 'exactly one continuation after confirmed completion')

    // The cycle is finished; a further tick on the same completed screen must stay silent.
    pane.delivered.length = 0
    await scheduledTick(service)
    assert.deepStrictEqual(nudges(pane.delivered), [], 'the continuation prompt is sent once per cycle')
  } finally {
    await db.close()
  }
})

test('the implementer of a task it just handed to review is still rescued from the wall', async () => {
  const pane = paneHarness(WALL_PANE)
  const { db, service, warnings } = await newService(pane.runner)
  try {
    const { agent } = await boundAgent(service, 'sess-handoff')
    const reviewer = await peerAgent(service, 'sess-handoff-reviewer', ['reviewer'])
    await handedOffTask(service, agent.id, reviewer.id)
    pane.delivered.length = 0

    const graph = await (service as any).getTaskGraphAsync(`work::workspace-${WS}`)
    assert.ok(
      agentIdsHoldingRecoverableWorkFromGraph(graph).has(agent.id),
      'the gate must count the implementer of a task it just handed to review'
    )

    await wakeTick(service)

    assert.deepStrictEqual(warnings, [], 'the tick must not swallow a failure on this path')
    assert.deepStrictEqual(
      compactCommands(pane.delivered),
      ['/compact'],
      'handoff work counts: the pane still has to answer the review outcome'
    )
  } finally {
    await db.close()
  }
})

test('the reviewer of a task it just routed to QA is still rescued from the wall', async () => {
  const pane = paneHarness(WALL_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const { agent } = await boundAgent(service, 'sess-handoff-qa', ['reviewer'])
    const implementer = await peerAgent(service, 'sess-handoff-impl', ['dev'])
    const qa = await peerAgent(service, 'sess-handoff-qa-peer', ['qa'])
    const reviewed = await handedOffTask(service, implementer.id, agent.id)
    await service.updateTaskAsync({ id: reviewed.id, status: 'review_in_progress', actorAgentId: agent.id })
    await service.updateTaskAsync({
      id: reviewed.id,
      status: 'ready_for_qa',
      actorAgentId: agent.id,
      metadata: { requiredRoles: ['qa'], assignedAgentId: qa.id }
    })
    pane.delivered.length = 0

    await wakeTick(service)

    assert.deepStrictEqual(
      compactCommands(pane.delivered),
      ['/compact'],
      'the immediate predecessor of the QA stage is the reviewer, not the implementer'
    )
  } finally {
    await db.close()
  }
})

test('a confirmed compaction the runtime did not drive still gets exactly one continuation', async () => {
  // The %2889 second half: the operator sent /compact by hand, Claude finished and returned to an
  // idle prompt, and no continuation ever arrived because the recovery only nudged cycles it had
  // started itself. The runtime cannot tell an operator-driven compact from its own once the
  // process has restarted and the in-memory cycle map is empty, so it must not depend on having
  // started the cycle to finish it.
  const pane = paneHarness(COMPACTED_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const { agent } = await boundAgent(service, 'sess-manual-compact')
    await inFlightTask(service, agent.id)
    pane.delivered.length = 0

    await scheduledTick(service)
    assert.strictEqual(nudges(pane.delivered).length, 1, 'the stranded pane is resumed once')

    // The Compacted line stays on screen for as long as the session sits there, so the re-nudge
    // guard has to survive it rather than rely on the screen changing.
    pane.delivered.length = 0
    await scheduledTick(service)
    await scheduledTick(service)
    assert.deepStrictEqual(nudges(pane.delivered), [], 'the same completed compaction is never nudged twice')
  } finally {
    await db.close()
  }
})

test('a compaction whose only output below the marker is hook and re-injection rows is still continued', async () => {
  // The screen the deployment actually produces. Tool-result rows under the marker are the
  // compaction's own aftermath, not an answer to it, so this pane is still stranded.
  const pane = paneHarness(COMPACTED_PANE_WITH_HOOK_OUTPUT)
  const { service, db } = await newService(pane.runner)
  try {
    const { agent } = await boundAgent(service, 'sess-hook-output-compact')
    await inFlightTask(service, agent.id)
    pane.delivered.length = 0

    await scheduledTick(service)

    assert.strictEqual(
      nudges(pane.delivered).length,
      1,
      'the recovery must still fire on the pane shape production really shows'
    )
  } finally {
    await db.close()
  }
})

test('a runtime restart over an already-continued compaction sends no second continuation', async () => {
  // The re-nudge guard above is in-memory, so it dies with the process (finding 05d8c1cf). The
  // Compacted marker does not: it sits in the scrollback for the rest of the session, and every
  // restart would otherwise read it as a fresh unattended completion and wake a healthy pane once
  // per tick. What separates the two cases is on screen, below the marker.
  const pane = paneHarness(COMPACTED_PANE)
  const first = await newService(pane.runner)
  let db = first.db
  try {
    const { agent } = await boundAgent(first.service, 'sess-restart-compact')
    await inFlightTask(first.service, agent.id)
    pane.delivered.length = 0

    await scheduledTick(first.service)
    assert.strictEqual(nudges(pane.delivered).length, 1, 'setup: the stranded pane is resumed once')

    // The continuation on screen is an operator-typed one, not the runtime's own wake line. A
    // `codorq-wake:` echo would also be caught by the generic pending-wake dedupe, so this fixture
    // deliberately leaves only the recovery's own idempotency to hold — mutate it and this fails.
    pane.setPane([
      '  ⎿  Compacted (ctrl+o to see full summary)',
      '❯ continue where you left off',
      ...LIVE_FOOTER
    ].join('\n'))

    // The restart: a brand-new MemoryService over the same durable state and the same pane, with
    // no recovery cycle in memory — exactly what the production timer wakes up into.
    const restarted = await newService(pane.runner, db)
    db = restarted.db
    pane.delivered.length = 0
    await scheduledTick(restarted.service)
    await scheduledTick(restarted.service)

    assert.deepStrictEqual(
      nudges(pane.delivered),
      [],
      'a completion the pane shows as already answered must not be continued again after a restart'
    )
  } finally {
    await db.close()
  }
})

test('a stalled pane whose agent holds no recoverable work receives no keystrokes', async () => {
  const pane = paneHarness(WALL_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    await boundAgent(service, 'sess-no-work')
    pane.delivered.length = 0

    await wakeTick(service)

    assert.deepStrictEqual(compactCommands(pane.delivered), [], 'no in-flight work means the pane is the operator\'s')
    assert.deepStrictEqual(nudges(pane.delivered), [])
  } finally {
    await db.close()
  }
})

test('a wall in a pane with visible agent work is declined and recorded, with no keystrokes', async () => {
  // Same wall, but the pane is mid-turn: the compact keystroke would land in a running turn. A
  // running turn renders its spinner directly above the input line, in place of the finished-turn
  // summary rows; that position is what the busy-pane predicate reads since task b8611307, so the
  // fixture must show the spinner there rather than appended below the footer.
  const busyWall = [
    ...WALL_PANE.split('\n').slice(0, -LIVE_FOOTER.length),
    '✻ Thinking… (esc to interrupt)',
    ...LIVE_FOOTER.slice(2)
  ].join('\n')
  const pane = paneHarness(busyWall)
  const { db, service } = await newService(pane.runner)
  try {
    const { agent } = await boundAgent(service, 'sess-busy')
    await inFlightTask(service, agent.id)
    pane.delivered.length = 0

    await wakeTick(service)

    assert.deepStrictEqual(compactCommands(pane.delivered), [], 'a busy pane must fail closed')
    const events = service.listChannelHistory(`workspace/${WS}/scheduler`, 50)
    assert.ok(
      events.some((item) => item.message.includes('context_stall_detected_declined:pane_busy')),
      'the declined wall must leave durable evidence naming the gate that held it'
    )
  } finally {
    await db.close()
  }
})

test('a pending wake the walled pane can never answer does not block the compact', async () => {
  const pane = paneHarness(WALL_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const { agent, binding } = await boundAgent(service, 'sess-pending-wake')
    await inFlightTask(service, agent.id)

    // The live shape (task c89926ca): the pane was woken normally — a handoff auto-continue, a
    // dispatch — and hit the wall before it could answer. Clearing that pending ack needs an MCP
    // call the walled session cannot make, so ordinary wake dedupe would hold the compact off for
    // the whole ack window, and the next tick would find the same unanswerable entry again.
    ;((service as any).pendingAcks as Map<string, number>).set(binding.id, Date.now())
    ;((service as any).pendingWakeTargets as Map<string, number>)
      .set(`${PANE.name}:${PANE.win}.${PANE.pane}`, Date.now())
    pane.delivered.length = 0

    await wakeTick(service)

    assert.deepStrictEqual(
      compactCommands(pane.delivered),
      ['/compact'],
      'the one keystroke that can revive the pane must outrank dedupe of a dead wake'
    )
  } finally {
    await db.close()
  }
})

test('a pending wake owned by another scheduler path is preserved, and the continuation retries later', async () => {
  const pane = paneHarness(WALL_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const { agent, binding } = await boundAgent(service, 'sess-foreign-wake')
    await inFlightTask(service, agent.id)
    pane.delivered.length = 0

    await scheduledTick(service)
    assert.strictEqual(compactCommands(pane.delivered).length, 1, 'setup: the compact must be driven first')

    // Our compact was acknowledged and a different scheduler path then woke the same binding.
    // The pending maps are keyed by binding, so the continuation must not mistake that entry for
    // its own and delete it (finding fb31dde9).
    const pendingContexts = (service as any).pendingWakeContexts as Map<string, any>
    const pendingAcks = (service as any).pendingAcks as Map<string, number>
    pendingContexts.set(binding.id, {
      workspaceId: WS,
      agentId: agent.id,
      taskId: 'unrelated-task-id',
      title: 'unrelated wake',
      target: `${PANE.name}:${PANE.win}.${PANE.pane}`,
      reason: 'assigned_work',
      retries: 0
    })
    pendingAcks.set(binding.id, Date.now())

    pane.setPane(COMPACTED_PANE)
    pane.delivered.length = 0
    await scheduledTick(service)

    assert.deepStrictEqual(nudges(pane.delivered), [], 'the continuation must defer to the newer wake')
    assert.strictEqual(
      pendingContexts.get(binding.id)?.taskId,
      'unrelated-task-id',
      'the other path keeps ownership of its wake, including its ack-timeout escalation'
    )
    assert.ok(pendingAcks.has(binding.id), 'the other wake still awaits its own acknowledgement')

    // The other wake is acknowledged, through the same release the ack path uses. The recovery
    // cycle was only deferred, never spent, so the single continuation is still delivered.
    ;(service as any).clearPendingWake(binding.id)
    pane.delivered.length = 0
    await scheduledTick(service)
    assert.strictEqual(nudges(pane.delivered).length, 1, 'the deferred continuation arrives on a later tick')
  } finally {
    await db.close()
  }
})

test('a workspace that throws early in the tick does not starve a later workspace of recovery', async () => {
  const pane = paneHarness(WALL_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const FAILING_WS = 'ws-stall-wiring-failing'
    service.upsertWorkspace({ id: FAILING_WS, title: 'Fails first', paths: ['/tmp/ws-stall-wiring-failing'] })
    const { agent } = await boundAgent(service, 'sess-boundary')
    await inFlightTask(service, agent.id)

    const failing = await service.findWorkspaceAsync(FAILING_WS)
    const recovering = await service.findWorkspaceAsync(WS)
    assert.ok(failing && recovering)
    // listWorkspacesAsync orders by updated_at, which cannot pin which workspace the tick reaches
    // first; the subject here is the loop body's error boundary, so the order is fixed explicitly.
    ;(service as any).listWorkspacesAsync = async () => [failing, recovering]

    const rehydrate = (service as any).rehydrateLiveTerminalBoundAgentsAsync.bind(service)
    ;(service as any).rehydrateLiveTerminalBoundAgentsAsync = async (workspaceId: string) => {
      if (workspaceId === FAILING_WS) throw new Error('injected workspace failure')
      return rehydrate(workspaceId)
    }
    pane.delivered.length = 0

    await scheduledTick(service)

    assert.deepStrictEqual(
      compactCommands(pane.delivered),
      ['/compact'],
      'the stranded agent in the second workspace must still be recovered'
    )
  } finally {
    await db.close()
  }
})

test('a healthy pane with in-flight work is never compacted', async () => {
  const pane = paneHarness(HEALTHY_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const { agent } = await boundAgent(service, 'sess-healthy')
    await inFlightTask(service, agent.id)
    pane.delivered.length = 0

    await wakeTick(service)

    assert.deepStrictEqual(compactCommands(pane.delivered), [], 'no wall means no recovery')
  } finally {
    await db.close()
  }
})

// AC4 (task e24975ba): the wall/recovery-cycle gate on auto_continue must not be over-broad. A
// healthy, non-walled pane still gets its normal event-driven auto_continue immediately after a
// stage handoff -- the gate that suppresses a competing prompt at the wall must stay narrow to
// that condition, not silence auto_continue in general.
test('a healthy pane with no wall still gets its normal auto_continue after a stage handoff', async () => {
  const pane = paneHarness(HEALTHY_PANE)
  const { db, service, warnings } = await newService(pane.runner)
  try {
    const { agent } = await boundAgent(service, 'sess-healthy-handoff')
    const reviewer = await peerAgent(service, 'sess-healthy-handoff-reviewer', ['reviewer'])
    pane.delivered.length = 0

    const nextTask = service.createTask({ listId: `work::workspace-${WS}`, title: 'Next healthy executable task', status: 'draft', metadata: { workspaceId: WS, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready', nextTask.id)
    await handedOffTask(service, agent.id, reviewer.id)
    // maybeAutoContinueActorAsync is fired unawaited off the status transition; a real await
    // (matching the pattern the other handoff tests already use before asserting) drains its
    // microtask chain before assertions run.
    await (service as any).getTaskGraphAsync(`work::workspace-${WS}`)
    await new Promise((resolve) => setTimeout(resolve, 50))

    assert.deepStrictEqual(warnings, [], 'a healthy pane must not warn on its own auto_continue')
    assert.ok(
      pane.delivered.some((text) => text === 'C-m' || text === 'Enter'),
      'the healthy pane still receives a submitted auto_continue wake, not a silently suppressed one'
    )
  } finally {
    await db.close()
  }
})

// Finding 983b7bcb (task e24975ba): 'nudged' is the recovery cycle's own COMPLETED phase, kept in
// contextStallRecoveryStates only so a later tick can confirm the compact-completion marker has
// scrolled off screen -- it is not evidence of an in-flight recovery still waiting on the wall.
// Gating auto_continue on ANY state entry (rather than only the pre-resume compact_sent/clear_sent
// phases) would strand an agent who already resumed from a past stall and later hands off healthy,
// unrelated work: the leftover 'nudged' marker would silently suppress its next auto_continue too.
test('a completed nudged recovery cycle does not suppress a later healthy handoff auto_continue', async () => {
  const pane = paneHarness(HEALTHY_PANE)
  const { db, service, warnings } = await newService(pane.runner)
  try {
    const { agent } = await boundAgent(service, 'sess-nudged-then-healthy')
    const reviewer = await peerAgent(service, 'sess-nudged-then-healthy-reviewer', ['reviewer'])
    // Seed the completed state a prior recovery cycle would have left behind.
    ;(service as any).contextStallRecoveryStates.set(agent.id, { phase: 'nudged', atMs: Date.now() })
    pane.delivered.length = 0

    const nextTask = service.createTask({ listId: `work::workspace-${WS}`, title: 'Next healthy executable task', status: 'draft', metadata: { workspaceId: WS, assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready', nextTask.id)
    await handedOffTask(service, agent.id, reviewer.id)
    await (service as any).getTaskGraphAsync(`work::workspace-${WS}`)
    await new Promise((resolve) => setTimeout(resolve, 50))

    assert.deepStrictEqual(warnings, [], 'a completed recovery cycle must not itself produce a warning')
    assert.ok(
      pane.delivered.some((text) => text === 'C-m' || text === 'Enter'),
      'a leftover nudged marker must not suppress the next healthy auto_continue'
    )
  } finally {
    await db.close()
  }
})
