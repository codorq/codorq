process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import {
  DEFAULT_CONTEXT_POLICY,
  evaluateAndInjectContextPolicyAsync,
  type ContextPolicyDeps,
  type LastContextDirective
} from '../src/core/context-policy.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { namespacedPaneId } from './support/pane-ids.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

/**
 * Task 7d6b882c. Two live regressions, one defect: the scheduler evaluated context policy and
 * then carried on dispatching in the same tick, because the policy's per-agent decision was
 * discarded. A pane at 94% writing a checkpoint for /clear kept receiving ordinary work wakes --
 * spending the context the directive was trying to reclaim, at the point where there was least
 * of it left to spend.
 */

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

const WS = 'ws-context-protection'
const PANE = { name: 'tns-codorq-prot', win: 0, pane: 3 }

const BUSY_PANE = [
  '✻ Thinking…',
  '  ⎿  $ npm run typecheck',
  '     running…',
  '───────────────────────────────────────────────────────────────',
  '   [Opus 5] 📁 codorq | 🌿 main ~1',
  '   █████████░ 94% | 188K/200K | ⏱️ 1427m 46s',
  '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'
].join('\n')

// A quiet Claude pane at a turn boundary: an empty composer row is the last line, so an ordinary
// work wake is allowed through the busy gate. The coalescing half needs deliveries to succeed.
const QUIET_PANE = [
  '  ⎿  done',
  '───────────────────────────────────────────────────────────────',
  '   [Opus 5] 📁 codorq | 🌿 main',
  '   ██░░░░░░░░ 20% | 40K/200K',
  '❯ '
].join('\n')

function paneHarness(initial: string, currentCommand = 'claude') {
  let paneText = initial
  const delivered: string[] = []
  const buffers = new Map<string, string>()

  const runner: TmuxRunner = (args) => {
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
    switch (args[0]) {
      case 'capture-pane':
        return ok(paneText)
      case 'display-message': {
        const format = args[args.length - 1]
        if (format.includes('cursor_y')) return ok(String(paneText.split('\n').length - 1))
        if (format.includes('pane_current_command')) return ok(currentCommand)
        // The bound pane id (primaryPaneId below): a checkpoint instruction checks it before writing.
        if (format.includes('pane_id')) return ok(`%90000${PANE.pane}`)
        return ok('')
      }
      case 'list-panes':
        return ok(`%${PANE.pane}\t${PANE.name}\t${PANE.win}\t${PANE.pane}\tpane-title\t/tmp\tclaude`)
      case 'set-buffer':
        buffers.set(args[2], args[args.length - 1])
        return ok()
      case 'paste-buffer': {
        const text = buffers.get(args[args.indexOf('-b') + 1])
        if (text) {
          delivered.push(text)
          paneText = `${paneText}\n${text}`
        }
        return ok()
      }
      case 'send-keys': {
        const literal = args.slice(1).filter((arg) => !arg.startsWith('-') && arg !== args[args.indexOf('-t') + 1]) // the target, coordinate or pane id
        const text = literal.filter((arg) => arg !== 'Enter' && arg !== 'C-u' && arg !== 'Escape').join(' ')
        if (text.trim()) delivered.push(text)
        if (args.includes('Enter') || args.includes('C-m')) paneText = `${paneText}\n❯ `
        return ok()
      }
      default:
        return ok()
    }
  }

  return { runner, setPane: (text: string) => { paneText = text }, delivered }
}

async function newService(runner: TmuxRunner) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    backgroundTimersDisabled: true,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: ((args) => provider.merge(args, runner(args))) satisfies TmuxRunner
  } as never)
  providers.set(service, provider)
  service.upsertWorkspace({ id: WS, title: 'Context protection', paths: ['/tmp/ws-context-protection'] })
  return { db, service }
}

async function boundAgentAtUsage(
  service: MemoryService,
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  sessionId: string,
  pct: number,
  roles: string[] = ['dev', 'qa']
) {
  const agent = await service.registerAgentInstance({ workspaceId: WS, family: 'claude', roles, sessionId } as never)
  providers.get(service)?.declare({ id: namespacedPaneId(PANE.pane), session: PANE.name, window: PANE.win, index: PANE.pane, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId: WS,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: PANE.name,
    primaryWindowIndex: PANE.win,
    primaryPaneId: `%90000${PANE.pane}`
  })
  await service.createTerminalBinding({
    workspaceId: WS,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: PANE.name,
    tmuxWindowIndex: PANE.win,
    tmuxPaneIndex: PANE.pane
  })
  await setUsage(service, sessionId, agent.id, pct)
  const aged = new Date(Date.now() - 45_000).toISOString()
  db.raw().prepare('UPDATE terminal_bindings SET last_heartbeat_at = ? WHERE agent_id = ?').run(aged, agent.id)
  return agent
}

async function setUsage(service: MemoryService, sessionId: string, agentId: string, pct: number) {
  await service.heartbeatRuntimeSessionAsync({
    sessionId,
    agentId,
    contextUsage: {
      usedTokens: Math.round((pct / 100) * 200_000),
      windowTokens: 200_000,
      pct,
      source: 'claude-transcript',
      measuredAt: new Date().toISOString()
    }
  })
}

const scheduledTick = (service: MemoryService) => (service as never as { runIdleWakeTick(): Promise<void> }).runIdleWakeTick()
const directives = (delivered: string[]) =>
  delivered.filter((t) => t.includes('codorq-compact:') || t.includes('codorq-clear:'))
// Bare control keys (the Enter that submits whatever was pasted) are delivery mechanics, not a
// prompt; only pasted text counts as a wake reaching the pane.
const CONTROL_KEYS = new Set(['C-m', 'C-u', 'Enter', 'Escape'])
const workWakes = (delivered: string[]) =>
  delivered.filter((t) =>
    !t.includes('codorq-compact:') &&
    !t.includes('codorq-clear:') &&
    !t.startsWith('/') &&
    !CONTROL_KEYS.has(t.trim())
  )

let taskSeq = 0
function actionableQaTask(service: MemoryService, agentId: string, title?: string) {
  const task = service.createTask({
    listId: `work::workspace-${WS}`,
    title: title ?? `Actionable QA work #${++taskSeq} the pane must NOT be handed right now`,
    status: 'ready',
    metadata: {
      workspaceId: WS,
      requiredRoles: ['qa'],
      assignedAgentId: agentId,
      acceptanceCriteria: ['a'],
      testPlan: ['b']
    }
  })
  return task
}

test('a pane at 94% gets its directive while genuine visible work still defers ordinary work', async () => {
  const pane = paneHarness(BUSY_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const agent = await boundAgentAtUsage(service, db, 'sess-prot-hard', 94)
    actionableQaTask(service, agent.id)
    pane.delivered.length = 0

    await scheduledTick(service)

    assert.equal(directives(pane.delivered).length, 1, 'exactly one context directive')
    assert.deepEqual(
      workWakes(pane.delivered),
      [],
      'the visible-work guard, rather than the percentage policy, defers ordinary delivery'
    )
  } finally {
    await db.close()
  }
})

test('context percentage policy does not block an ordinary wake at the hard threshold', async () => {
  const pane = paneHarness(QUIET_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const agent = await boundAgentAtUsage(service, db, 'sess-prot-evidence', 94)
    const task = actionableQaTask(service, agent.id)
    ;(service as never as { contextProtectionHolds: Map<string, any> }).contextProtectionHolds.set(agent.id, {
      action: 'compact', pct: 94, threshold: 90, reason: 'hard_threshold', hard: true, refreshedAtMs: Date.now()
    })

    // A wake raised outside the tick uses the same delivery path as routine/general wakes.
    const binding = (await service.listTerminalBindings(WS)).find((b) => b.agentId === agent.id)
    const result = await (service as never as {
      sendWakeToBindingAsync(input: unknown): Promise<{ ok: boolean; reason?: string }>
    }).sendWakeToBindingAsync({
      workspaceId: WS,
      agent: await service.getAgentInstanceByIdAsync(agent.id),
      binding,
      target: `${PANE.name}:${PANE.win}.${PANE.pane}`,
      prompt: 'ordinary work nudge',
      taskId: task.id,
      title: 'Ordinary work',
      reason: 'context_policy_delivery_check',
      requireExecutableWork: false
    })

    assert.equal(result.ok, true, `hard percentage protection by itself is not a wake delivery gate: ${JSON.stringify(result)}`)
    assert.equal(result.reason, undefined)
  } finally {
    await db.close()
  }
})

test('an 83% advisory soft hold also allows an ordinary work wake', async () => {
  const pane = paneHarness(QUIET_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const agent = await boundAgentAtUsage(service, db, 'sess-prot-recover', 83)
    const task = actionableQaTask(service, agent.id)
    ;(service as never as { contextProtectionHolds: Map<string, any> }).contextProtectionHolds.set(agent.id, {
      action: 'compact', pct: 83, threshold: 75, reason: 'soft_threshold', hard: false, refreshedAtMs: Date.now()
    })

    const binding = (await service.listTerminalBindings(WS)).find((b) => b.agentId === agent.id)
    const send = async () => (service as never as {
      sendWakeToBindingAsync(input: unknown): Promise<{ ok: boolean; reason?: string }>
    }).sendWakeToBindingAsync({
      workspaceId: WS,
      agent: await service.getAgentInstanceByIdAsync(agent.id),
      binding,
      target: `${PANE.name}:${PANE.win}.${PANE.pane}`,
      prompt: 'ordinary work nudge',
      taskId: task.id,
      title: 'Ordinary work',
      reason: 'assigned_claim',
      requireExecutableWork: false
    })

    const result = await send()
    assert.equal(result.ok, true, `advisory soft percentage protection is informational, not a delivery gate: ${JSON.stringify(result)}`)
  } finally {
    await db.close()
  }
})

test('an identical unanswered wake is coalesced, and the agent acting releases the window', async () => {
  const pane = paneHarness(QUIET_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    // Well below any context threshold: this half is about duplicate wakes, not protection.
    const agent = await boundAgentAtUsage(service, db, 'sess-coalesce', 20)
    const first = actionableQaTask(service, agent.id)
    const second = actionableQaTask(service, agent.id)
    // Distinct titles, exactly as the scheduler passes them.
    const taskTitles = new Map([[first.id, first.title], [second.id, second.title]])
    assert.notEqual(first.title, second.title, 'the two tasks must not share a title')
    const binding = (await service.listTerminalBindings(WS)).find((b) => b.agentId === agent.id)

    const send = async (taskId: string) => (service as never as {
      sendWakeToBindingAsync(input: unknown): Promise<{ ok: boolean; reason?: string }>
    }).sendWakeToBindingAsync({
      workspaceId: WS,
      agent: await service.getAgentInstanceByIdAsync(agent.id),
      binding,
      target: `${PANE.name}:${PANE.win}.${PANE.pane}`,
      taskId,
      // Every ordinary dispatch site passes the TASK TITLE here, so the regression must too:
      // with a constant title the coalescing key discriminates per task by another name and the
      // reported burst walks straight through.
      title: taskTitles.get(taskId) ?? taskId,
      reason: 'assigned_claim',
      // The gate under test runs before terminal delivery; skipping injection keeps this test
      // about coalescing rather than about tmux submitted-turn verification, which has its own
      // suite. The reservation that opens the coalescing window is recorded either way.
      skipTerminalInjection: true
    })

    const delivered = await send(first.id)
    assert.equal(delivered.ok, true, `the first wake reaches the pane (refused: ${JSON.stringify(delivered)})`)

    // The same prompt again, for a DIFFERENT task. The prompt-keyed dedupe never caught this:
    // it is the shape that produced four wakes in five minutes.
    const repeat = await send(second.id)
    assert.equal(repeat.ok, false)
    assert.equal(repeat.reason, 'coalesced_equivalent_wake')

    // The agent answers with a durable task-linked write. That is what the outstanding prompt was
    // asking for, so the window must not keep suppressing the next genuinely new transition.
    service.updateTask({ id: first.id, status: 'in_progress', actorAgentId: agent.id })

    const afterAction = await send(second.id)
    assert.notEqual(
      afterAction.reason,
      'coalesced_equivalent_wake',
      'an answered prompt releases the sibling coalescing timers for this pane'
    )
  } finally {
    await db.close()
  }
})

test('a different kind of wake is never coalesced away behind an unrelated one', async () => {
  const pane = paneHarness(QUIET_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const agent = await boundAgentAtUsage(service, db, 'sess-distinct', 20)
    const task = actionableQaTask(service, agent.id)
    const binding = (await service.listTerminalBindings(WS)).find((b) => b.agentId === agent.id)

    const send = async (reason: string, title: string) => (service as never as {
      sendWakeToBindingAsync(input: unknown): Promise<{ ok: boolean; reason?: string }>
    }).sendWakeToBindingAsync({
      workspaceId: WS,
      agent: await service.getAgentInstanceByIdAsync(agent.id),
      binding,
      target: `${PANE.name}:${PANE.win}.${PANE.pane}`,
      taskId: task.id,
      title,
      reason,
      skipTerminalInjection: true
    })

    assert.equal((await send('assigned_claim', 'Assigned work is waiting')).ok, true)
    const other = await send('stage_return', 'Stage return wakes implementer')
    assert.notEqual(
      other.reason,
      'coalesced_equivalent_wake',
      'coalescing must not swallow a distinct actionable transition'
    )
  } finally {
    await db.close()
  }
})

test('capturing a checkpoint counts as action evidence and refuses the wake landing on top of it', async () => {
  const pane = paneHarness(QUIET_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    // Below every context threshold on purpose: at 94% the context hold would refuse the wake and
    // prove nothing about the checkpoint signal AC3 names separately.
    const agent = await boundAgentAtUsage(service, db, 'sess-checkpoint', 20)
    const task = actionableQaTask(service, agent.id)
    const binding = (await service.listTerminalBindings(WS)).find((b) => b.agentId === agent.id)

    const send = async () => (service as never as {
      sendWakeToBindingAsync(input: unknown): Promise<{ ok: boolean; reason?: string }>
    }).sendWakeToBindingAsync({
      workspaceId: WS,
      agent: await service.getAgentInstanceByIdAsync(agent.id),
      binding,
      target: `${PANE.name}:${PANE.win}.${PANE.pane}`,
      taskId: task.id,
      title: task.title,
      reason: 'assigned_claim',
      skipTerminalInjection: true
    })

    assert.equal((await send()).ok, true, 'first wake lands')

    // The agent starts writing its checkpoint -- the most expensive possible moment to interrupt.
    await service.captureCheckpoint({
      workspaceId: WS,
      actorAgentId: agent.id,
      activeTaskId: task.id,
      status: 'capturing continuation state before /clear',
      nextSteps: ['resume the task'],
      trigger: 'pre_compact'
    })

    // The checkpoint released the pane's timers, so a NEW actionable transition is allowed...
    assert.notEqual((await send()).reason, 'coalesced_equivalent_wake')

    // ...but the checkpoint itself is action evidence, so the wake sitting unanswered on the pane
    // is not repeated on top of it.
    const repeat = await send()
    assert.equal(repeat.ok, false)
    assert.equal(repeat.reason, 'coalesced_equivalent_wake')
  } finally {
    await db.close()
  }
})

test('protection in cooldown is reserved for the hard threshold', async () => {
  // Cooldown is the only place the hard/soft distinction changes the answer, and it is a property
  // of the policy result rather than of tmux, so it is asserted directly. cooldownMinutes defaults
  // to 20: holding an 80% pane off all work for that long because it ignored one soft directive
  // costs more than the directive saves, while at 94% there is no runway left to give back.
  const policy = { ...DEFAULT_CONTEXT_POLICY }
  const nowMs = 1_000_000_000_000
  const inCooldown = nowMs - 60_000

  const deps = (last: Map<string, LastContextDirective>): ContextPolicyDeps => ({
    now: () => nowMs,
    getLastDirective: (agentId) => last.get(agentId),
    setLastDirective: () => {},
    injectCompactDirectiveAsync: async () => ({ ok: true }),
    recordCompactDirectiveEventAsync: async () => {}
  })
  const binding = (pct: number) => ({
    id: 'b1', workspaceId: 'ws', agentId: 'a1', status: 'live',
    contextUsage: { pct, source: 'claude-transcript', measuredAt: 'x' },
    createdAt: 'x', updatedAt: 'x'
  } as never)
  const agents = [{ id: 'a1', family: 'claude', status: 'active' } as never]
  const ws = { metadata: undefined, leadAgentId: undefined } as never

  // Soft directive already sent, pane sat still at 82%: cooldown, and NOT held.
  const soft = await evaluateAndInjectContextPolicyAsync(
    deps(new Map([['a1', { atMs: inCooldown, pct: 82, escalated: false }]])),
    { workspace: ws, bindings: [binding(82)], agents }
  )
  assert.equal(soft.has('a1'), false, 'an ignored soft directive stops holding the pane after it goes out')

  // Same situation past the hard threshold: still held for the whole cooldown.
  const hard = await evaluateAndInjectContextPolicyAsync(
    deps(new Map([['a1', { atMs: inCooldown, pct: 94, escalated: true }]])),
    { workspace: ws, bindings: [binding(94)], agents }
  )
  assert.equal(hard.get('a1')?.reason, 'cooldown')
  assert.equal(hard.get('a1')?.hard, true, 'at the hard threshold the cooldown keeps protecting')

  assert.ok(policy.cooldownMinutes > 0)
})

test('an empty worker stays silent before a dead-session refusal', async () => {
  const pane = paneHarness(QUIET_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    const agent = await boundAgentAtUsage(service, db, 'sess-empty-refusal', 20)
    const binding = (await service.listTerminalBindings(WS)).find((b) => b.agentId === agent.id)!
    const internals = service as never as {
      sendWakeToBindingAsync(input: unknown): Promise<{ ok: boolean; reason?: string }>
    }
    const refused = await internals.sendWakeToBindingAsync({
      workspaceId: WS, agent,
      binding: { ...binding, sessionId: 'sess-no-such-session', tmuxPaneId: undefined },
      target: `${PANE.name}:${PANE.win}.${PANE.pane}`,
      taskId: 'missing-task', title: 'No executable recipient work', reason: 'assigned_claim'
    })
    assert.deepEqual(refused, { ok: false, reason: 'no_executable_worker_work' })
    assert.equal(pane.delivered.length, 0, 'an empty worker must receive no terminal input')
  } finally {
    await db.close()
  }
})

test('a refusal in the same millisecond cannot withdraw a delivered wake\'s coalescing window (finding 53b3fdbe)', async () => {
  const pane = paneHarness(QUIET_PANE)
  const deadTarget = `${PANE.name}:${PANE.win}.4`
  // The dead pane shows neutral text. With executable recipient work it reaches the bound-session
  // refusal after reservation; neutral text alone must not bypass quiet-worker queue gating.
  const runner: TmuxRunner = (args) =>
    args[0] === 'capture-pane' && args.includes(deadTarget)
      ? { status: 0, stdout: 'Waiting for input\n', stderr: '' }
      : pane.runner(args)
  const { db, service } = await newService(runner)
  const realNow = Date.now
  try {
    const agent = await boundAgentAtUsage(service, db, 'sess-same-ms', 20)
    const liveBinding = (await service.listTerminalBindings(WS)).find((b) => b.agentId === agent.id)!
    const deadBinding = { ...liveBinding, id: 'binding-dead-pane', sessionId: 'sess-no-such-session', tmuxPaneIndex: 4, tmuxPaneId: undefined }
    const internals = service as never as {
      sendWakeToBindingAsync(input: unknown): Promise<{ ok: boolean; reason?: string }>
      reportProviderCapacityAsync(input: unknown): Promise<unknown>
      pendingAcks: Map<string, number>
      pendingWakeContexts: Map<string, unknown>
      pendingWakeTargets: Map<string, unknown>
    }
    // The coalescing race needs real executable recipient work. Quiet-worker refusal without
    // that work is covered separately, so its pane-inspection cache cannot affect this barrier.
    const task = service.createTask({
      listId: `work::workspace-${WS}`, title: 'Executable same-millisecond recipient work',
      status: 'ready', complexity: 1,
      metadata: { workspaceId: WS, requiredRoles: ['dev'], assignedAgentId: agent.id,
        acceptanceCriteria: ['preserve delivered wake reservation'], testPlan: ['same-millisecond refusal race'] }
    })
    const send = async (binding: unknown, target: string, skipTerminalInjection: boolean) => internals.sendWakeToBindingAsync({
      workspaceId: WS,
      agent: await service.getAgentInstanceByIdAsync(agent.id),
      binding,
      target,
      taskId: task.id,
      title: 'Same-millisecond coalescing',
      reason: 'assigned_claim',
      skipTerminalInjection
    })

    // Hold the dead-pane attempt after its coalescing check and before its reservation, so the
    // delivered attempt reserves in between, in the same millisecond.
    const frozen = realNow()
    Date.now = () => frozen
    let reachedBarrier!: () => void
    const atBarrier = new Promise<void>((resolve) => { reachedBarrier = resolve })
    let release!: () => void
    const barrier = new Promise<void>((resolve) => { release = resolve })
    const reportCapacity = internals.reportProviderCapacityAsync.bind(service)
    internals.reportProviderCapacityAsync = async (input: unknown) => {
      reachedBarrier()
      await barrier
      return reportCapacity(input)
    }
    const refusedAttempt = send(deadBinding, deadTarget, false)
    await Promise.race([
      atBarrier,
      refusedAttempt.then((result) => { throw new Error(`dead-pane attempt returned before barrier: ${JSON.stringify(result)}`) }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('the dead-pane attempt never reached the post-check barrier')), 5_000))
    ])
    const delivered = await send(liveBinding, `${PANE.name}:${PANE.win}.${PANE.pane}`, true)
    assert.equal(delivered.ok, true, `the live pane's wake is delivered (refused: ${JSON.stringify(delivered)})`)
    release()
    assert.deepEqual(await refusedAttempt, { ok: false, reason: 'dead_session' })

    // Only the coalescing window may decide the next wake: drop the per-binding dedupe state.
    internals.pendingAcks.clear()
    internals.pendingWakeContexts.clear()
    internals.pendingWakeTargets.clear()
    Date.now = () => frozen + 1
    const repeat = await send({ ...liveBinding, id: 'binding-third' }, `${PANE.name}:${PANE.win}.5`, true)
    assert.deepEqual(repeat, { ok: false, reason: 'coalesced_equivalent_wake' }, 'the delivered wake still holds its coalescing window')
  } finally {
    Date.now = realNow
    await db.close()
  }
})
