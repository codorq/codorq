process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import * as contextLifecycle from '../src/core/context-lifecycle.js'
import { CONTEXT_CLEAR_RESUME_PROMPT } from '../src/core/context-stall-recovery.js'
import { deriveContextLifecycleChecks, evaluateAndInjectContextPolicyAsync, type ContextLifecycleCycleView } from '../src/core/context-policy.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import type { ContextUsage } from '../src/core/context-measurement.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

// Task ecf52da7. The per-family, checkpoint-gated lifecycle driven through the real scheduler tick
// (runIdleWakeTick) against scripted panes, so every assertion is on what actually reaches a pane
// and what the durable cycle row records.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22,
  maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

const WS = 'ws-context-lifecycle'
const FOOTER = [
  '───────────────────────────────────────────────────────────────',
  '   [Opus 5] 📁 codorq | 🌿 main ~1',
  '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'
]
// Mid-turn: a running tool and no prompt row, which the wake gate reads as busy.
const BUSY_PANE = ['✻ Thinking…', '  ⎿  $ npm run typecheck', '     running…', ...FOOTER].join('\n')
// Idle at a prompt with nothing typed: the receptive boundary.
const IDLE_PANE = ['  ⎿  done', '✻ Cogitated for 13m 31s', '───────────────────────────────────────────────────────────────', '❯ ', ...FOOTER].join('\n')

interface Pane {
  name: string
  win: number
  pane: number
  text: string
  command: string
  delivered: string[]
  submitKeys: string[]
  submitted?: boolean
  pendingPaste?: string
  checkpointFrame?: (prompt: string) => string
}

function checkpointFrame(rows: string[], transcript = '✻ Prior turn ended.'): string {
  return [transcript, FOOTER[0], ...rows, ...FOOTER, ''].join('\n')
}

function wrapCheckpointPrompt(prompt: string): string[] {
  const rows = ['❯']
  for (const word of prompt.split(' ')) {
    const row = rows.at(-1)!
    if (row.length + word.length + 1 <= 62) rows[rows.length - 1] = `${row} ${word}`
    else rows.push(`  ${word}`)
  }
  return rows
}

// Pane ids are namespaced so a fixture can never resolve against the operator's live tmux server
// (tests/test-pane-id-namespacing.test.ts).
const NAMESPACED_PANE_ID_BASE = 900000
const paneIdOf = (pane: number) => `%${NAMESPACED_PANE_ID_BASE + pane}`

function fleet(panes: Pane[]): TmuxRunner {
  const buffers = new Map<string, string>()
  const byTarget = (args: readonly string[]) => {
    const target = args[args.indexOf('-t') + 1] ?? ''
    return panes.find((p) => target === `${p.name}:${p.win}.${p.pane}` || target === paneIdOf(p.pane)) ?? panes[0]
  }
  return (args) => {
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
    const pane = byTarget(args)
    switch (args[0]) {
      case 'capture-pane':
        if (pane.command === 'claude' && pane.pendingPaste?.startsWith('codorq-compact:') && pane.text === IDLE_PANE) {
          // tmux -J joins soft wraps. Custom frames model content tmux could not join.
          if (!pane.submitted) return ok(pane.checkpointFrame?.(pane.pendingPaste) ??
            checkpointFrame(args.includes('-J') ? [`❯ ${pane.pendingPaste}`] : wrapCheckpointPrompt(pane.pendingPaste)))
          return ok(checkpointFrame(['❯ '], `> ${pane.pendingPaste}\n✻ Working…`))
        }
        if (!pane.submitted) {
          // A Codex paste must visibly reach its composer before Enter is authorized.
          if (pane.command === 'codex' && pane.pendingPaste) return ok(`${pane.text}\n› ${pane.pendingPaste}`)
          return ok(pane.text)
        }
        // Codex verification wants its turn-start status row directly above the composer.
        return ok(pane.command === 'codex' ? `${pane.text}\n• Working (0s • esc to interrupt)\n❯ ` : `${pane.text}\n❯ `)
      case 'display-message': {
        const format = args[args.length - 1]
        if (format.includes('cursor_y')) {
          const lines = pane.text.split('\n')
          const prompt = lines.findIndex((line) => line.trim() === '❯')
          return ok(String(prompt >= 0 ? prompt : lines.length - 1))
        }
        if (format.includes('cursor_x')) return ok('2')
        if (format === '#{pane_in_mode}') return ok('0')
        // The composer rule spans the pane.
        if (format === '#{pane_width}') return ok(String([...FOOTER[0]].length))
        if (format.includes('pane_current_command')) return ok(pane.command)
        if (format.includes('pane_id')) return ok(paneIdOf(pane.pane))
        return ok('')
      }
      case 'list-panes':
        return ok(panes.map((p) => `${paneIdOf(p.pane)}\t${p.name}\t${p.win}\t${p.pane}\tpane-title\t/tmp\t${p.command}`).join('\n'))
      case 'set-buffer':
        buffers.set(args[2], args[args.length - 1])
        return ok()
      case 'paste-buffer': {
        const text = buffers.get(args[args.indexOf('-b') + 1])
        if (text) pane.delivered.push(text)
        pane.submitted = false
        pane.pendingPaste = text
        return ok()
      }
      case 'send-keys': {
        const literal = args.slice(1).filter((arg) => !arg.startsWith('-') && arg !== `${pane.name}:${pane.win}.${pane.pane}` && arg !== paneIdOf(pane.pane))
        const text = literal.filter((arg) => !(['Enter', 'C-m', 'C-u', 'Escape'] as string[]).includes(arg)).join(' ')
        if (text.trim()) pane.delivered.push(text)
        if (literal.includes('Enter') || literal.includes('C-m')) {
          pane.submitted = true
          pane.submitKeys.push(args.at(-1)!)
        }
        return ok()
      }
      default:
        return ok()
    }
  }
}

/** Puts a new screen in the pane, as the client redrawing it would; a stale submit marker goes with it. */
function show(p: Pane, text: string): void {
  p.text = text
  p.pendingPaste = undefined
  p.submitted = false
}

function pane(index: number, text = BUSY_PANE, command = 'claude'): Pane {
  return { name: 'tns-codorq-lifecycle', win: 0, pane: index, text, command, delivered: [], submitKeys: [] }
}

async function newService(ctx: TestContext, panes: Pane[], contextPolicy?: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-398-composed-lifecycle-'))
  let db: Awaited<ReturnType<typeof createTestMemoryDb>> | undefined
  let service: MemoryService | undefined
  let closed = false
  const cleanup = async () => {
    if (closed) return
    closed = true
    try { await service?.close() } finally {
      try { await db?.close() } finally { rmSync(root, { recursive: true, force: true }) }
    }
  }
  ctx.after(cleanup)
  const config = buildTestMemoryConfig({ dbEngine: 'sqlite', dbPath: ':memory:', dataDir: root,
    memoryDir: join(root, 'memory'), longTermMemoryPath: join(root, 'MEMORY.md'),
    events: { enabled: false, dir: join(root, 'events') }, snapshots: { dir: join(root, 'snapshots') } })
  db = await createTestMemoryDb(config)
  const provider = providerProcessFixture()
  const runner = fleet(panes)
  const rolloutPath = join(root, 'rollout-codex.jsonl')
  service = new MemoryService(db, {
    ...config, dataDir: root, redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private',
    semantic: semanticDisabled, wakeInputRecheckDelayMs: 0, backgroundTimersDisabled: true,
    hostMachineIdReader: () => 'private-composed-lifecycle-host',
    processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader,
    contextResetCodexSessionsRoot: root,
    contextResetOpenFiles: () => {
      if (!existsSync(rolloutPath)) return []
      const stat = statSync(rolloutPath)
      return [{ path: rolloutPath, device: stat.dev, inode: stat.ino }]
    },
    tmuxRunner: (args: readonly string[]) => provider.merge(args, runner(args) as { status: number; stdout: string; stderr: string })
  })
  providers.set(service, provider)
  service.upsertWorkspace({ id: WS, title: 'Context lifecycle', paths: [root],
    metadata: contextPolicy ? { contextPolicy } : undefined })
  service.upsertTaskList({ id: `work::workspace-${WS}`, title: 'Private lifecycle tasks' })
  return { db, service, root, rolloutPath, cleanup }
}

async function boundAgent(
  service: MemoryService,
  target: Pane,
  input: { sessionId: string; family?: 'claude' | 'codex'; pct: number; calibrated?: boolean; bindSession?: boolean }
) {
  const family = input.family ?? 'claude'
  const agent = await service.registerAgentInstance({ workspaceId: WS, family, roles: ['dev'], model: family === 'codex' ? 'gpt-6.1-sol' : 'claude-opus-4-8', sessionId: input.sessionId })
  providers.get(service)?.declare({ id: paneIdOf(target.pane), session: target.name, window: target.win, index: target.pane, family })
  await service.startRuntimeSessionAsync({
    workspaceId: WS, agentId: agent.id, sessionId: input.sessionId,
    tmuxSessionName: target.name, primaryWindowIndex: target.win, primaryPaneId: `%${NAMESPACED_PANE_ID_BASE + target.pane}`
  })
  await service.createTerminalBinding({
    workspaceId: WS, agentId: agent.id, sessionId: input.bindSession === false ? undefined : input.sessionId,
    tmuxSessionName: target.name, tmuxWindowIndex: target.win, tmuxPaneIndex: target.pane, tmuxPaneId: paneIdOf(target.pane)
  })
  const usage: ContextUsage = {
    usedTokens: Math.round((input.pct / 100) * 200_000),
    windowTokens: 200_000,
    pct: input.pct,
    source: family === 'codex' ? 'codex-rollout' : 'claude-transcript',
    measuredAt: new Date().toISOString(),
    sourceEventAt: new Date().toISOString(),
    ...(input.calibrated === false ? { calibrated: false } : {})
  }
  await service.heartbeatRuntimeSessionAsync({ sessionId: input.sessionId, agentId: agent.id, contextUsage: usage })
  return agent
}

const tick = (service: MemoryService) => (service as never as { runIdleWakeTick(): Promise<void> }).runIdleWakeTick()
const store = (db: Awaited<ReturnType<typeof createTestMemoryDb>>) => ({ adapter: db.getAdapter() })
const directives = (p: Pane, kind: 'compact' | 'clear' = 'compact') => p.delivered.filter((text) => text.startsWith(`codorq-${kind}:`))
const commands = (p: Pane) => p.delivered.filter((text) => text === '/compact' || text === '/clear')

async function checkpointAndAcknowledge(service: MemoryService, agentId: string, sessionId: string, cycleId: string, action: 'compact' | 'clear' = 'compact') {
  await service.captureCheckpoint({
    workspaceId: WS, trigger: 'pre_compact', actorAgentId: agentId,
    activeTaskId: 'task-in-flight', status: 'in_progress', nextSteps: ['resume the integration']
  })
  const ack = await service.acknowledgeContextLifecycleCycleAsync({ cycleId, workspaceId: WS, agentId, runtimeSessionId: sessionId, action })
  // The executor requires a comparable source event strictly after the checkpoint.
  await new Promise(resolve => setTimeout(resolve, 2))
  const binding = (await service.listTerminalBindings(WS)).find(row => row.agentId === agentId)
  assert.ok(binding?.contextUsage)
  await service.heartbeatRuntimeSessionAsync({ agentId, sessionId, contextUsage: { ...binding.contextUsage,
    sourceEventAt: new Date().toISOString(), measuredAt: new Date().toISOString() } })
  return ack
}

async function onlyCycle(db: Awaited<ReturnType<typeof createTestMemoryDb>>, agentId: string) {
  const open = (await contextLifecycle.listOpenCycles(store(db), WS)).filter((cycle) => cycle.agentId === agentId)
  assert.equal(open.length, 1, `exactly one open cycle for ${agentId}, got ${open.length}`)
  return open[0]
}

test('automatic: one cycle, one directive, and /compact only after the acknowledged checkpoint at a receptive boundary', async ctx => {
  const p = pane(3)
  const { db, service, cleanup } = await newService(ctx, [p], { mode: 'automatic' })
  try {
    const agent = await boundAgent(service, p, { sessionId: 'sess-auto', pct: 93 })
    await tick(service)
    const cycle = await onlyCycle(db, agent.id)
    assert.equal(cycle.status, 'pending')
    assert.equal(cycle.action, 'compact')
    assert.equal(cycle.mode, 'automatic')
    assert.ok(cycle.deliveredAt, 'the directive reached the pane')
    assert.equal(directives(p).length, 1)
    assert.ok(directives(p)[0].includes(`contextLifecycleCycleId ${cycle.id}, contextLifecycleAction compact`))
    assert.match(directives(p)[0], /Await runtime reset\.$/)

    // Unacknowledged: further ticks inside the cooldown send nothing and never drive the command.
    await tick(service)
    assert.equal(directives(p).length, 1, 'no duplicate directive while the cycle is pending')
    assert.deepEqual(commands(p), [], 'no command without an acknowledged checkpoint')

    const ack = await checkpointAndAcknowledge(service, agent.id, 'sess-auto', cycle.id)
    assert.equal(ack.ok, true)
    if (ack.ok) assert.equal(ack.driver, 'runtime')
    show(p, BUSY_PANE)

    // Busy pane: the command waits and the cycle is neither consumed nor duplicated.
    await tick(service)
    await tick(service)
    assert.deepEqual(commands(p), [], 'a busy pane defers the command')
    const deferred = await onlyCycle(db, agent.id)
    assert.equal(deferred.status, 'ready')
    assert.match(deferred.lastOutcome ?? '', /^deferred:/)
    assert.equal(directives(p).length, 1, 'an acknowledged cycle is never re-prompted')

    show(p, IDLE_PANE)
    await tick(service)
    assert.deepEqual(commands(p), ['/compact'])
    const done = await contextLifecycle.getCycle(store(db), cycle.id)
    assert.equal(done?.status, 'command_delivered', 'submission alone is not a reset receipt')

    await tick(service)
    assert.deepEqual(commands(p), ['/compact'], 'a submitted compact is driven exactly once while waiting for reset proof')
    assert.equal(p.delivered.includes(CONTEXT_CLEAR_RESUME_PROMPT), false, 'compact does not owe a clear re-onboarding nudge')
    // The binding still reports 93% until the next heartbeat; that must not read as a fresh crossing.
    assert.equal(directives(p).length, 1, 'no new directive into a pane that is compacting')
  } finally {
    await cleanup()
  }
})

test('advisory: the acknowledged cycle becomes one operator item and the agent is not prompted again', async ctx => {
  const p = pane(4)
  // No cooldown: every tick decides afresh, so only the open cycle keeps the agent from being re-prompted.
  const { db, service, cleanup } = await newService(ctx, [p], { cooldownMinutes: 0 })
  try {
    const agent = await boundAgent(service, p, { sessionId: 'sess-advisory', pct: 93 })
    await tick(service)
    const cycle = await onlyCycle(db, agent.id)
    assert.equal(cycle.mode, 'advisory', 'advisory is the default')
    assert.match(directives(p)[0], /Await operator reset\.$/)

    assert.equal((await checkpointAndAcknowledge(service, agent.id, 'sess-advisory', cycle.id)).ok, true)
    show(p, IDLE_PANE)
    for (let i = 0; i < 3; i += 1) await tick(service)

    const waiting = await onlyCycle(db, agent.id)
    assert.equal(waiting.status, 'awaiting_operator')
    assert.equal(waiting.lastOutcome, 'awaiting_operator:advisory_mode')
    assert.deepEqual(commands(p), [], 'advisory never drives a command')
    assert.equal(directives(p).length, 1, 'repeated ticks send the agent nothing more (47d1b345)')

    const checks = (await service.memoryConsistencyChecks(WS)).checks
      .filter((check) => check.kind === 'context_lifecycle_awaiting_operator')
    assert.equal(checks.length, 1, 'one deduplicated operator item')
    assert.match(checks[0].title, /Run \/compact for/)
    assert.match(checks[0].title, new RegExp(paneIdOf(4)), 'names the pane')
    assert.match(checks[0].detail, new RegExp(agent.id))

    await service.resolveContextLifecycleCycleAsync({ workspaceId: WS, cycleId: cycle.id, resolution: 'complete', route: 'operator' })
    const after = (await service.memoryConsistencyChecks(WS)).checks
      .filter((check) => check.kind === 'context_lifecycle_awaiting_operator')
    assert.equal(after.length, 0, 'resolving the cycle clears the item')
    assert.equal((await contextLifecycle.getCycle(store(db), cycle.id))?.status, 'completed')
  } finally {
    await cleanup()
  }
})

test('disabled claude is left alone while Codex gets one checkpoint-gated compact cycle', async ctx => {
  const claudePane = pane(5)
  const codexPane = pane(6, IDLE_PANE, 'codex')
  const { db, service, rolloutPath, cleanup } = await newService(ctx, [claudePane, codexPane], { mode: 'automatic', families: { claude: { mode: 'disabled' } } })
  try {
    const claude = await boundAgent(service, claudePane, { sessionId: 'sess-claude-off', pct: 95 })
    const codex = await boundAgent(service, codexPane, { sessionId: 'sess-codex', family: 'codex', pct: 92 })
    for (let i = 0; i < 3; i += 1) await tick(service)

    assert.deepEqual(directives(claudePane), [], 'no lifecycle directive for a disabled family')
    assert.equal((await contextLifecycle.listOpenCycles(store(db), WS)).filter((c) => c.agentId === claude.id).length, 0, 'no cycle either')
    const holds = (service as never as { contextProtectionHolds: Map<string, unknown> }).contextProtectionHolds
    assert.equal(holds?.has?.(claude.id) ?? false, false, 'no protection hold, so ordinary task wakes still reach claude')

    const cycle = await onlyCycle(db, codex.id)
    assert.ok(cycle.deliveredAt)
    assert.equal(directives(codexPane).length, 1, 'exactly one advisory directive across repeated ticks')
    // The native compact contract is allowlisted only for an acknowledged lifecycle.
    assert.match(directives(codexPane)[0], /Await runtime reset/)
    assert.equal((await checkpointAndAcknowledge(service, codex.id, 'sess-codex', cycle.id)).ok, true)
    await new Promise(resolve => setTimeout(resolve, 5))
    const postCheckpointAt = new Date().toISOString()
    writeFileSync(rolloutPath, [
      JSON.stringify({ type: 'session_meta', timestamp: postCheckpointAt, payload: { id: 'sess-codex' } }),
      JSON.stringify({ type: 'event_msg', timestamp: postCheckpointAt, payload: { type: 'task_complete', turn_id: 'turn-1' } })
    ].join('\n') + '\n')
    await service.heartbeatRuntimeSessionAsync({
      sessionId: 'sess-codex', agentId: codex.id,
      contextUsage: { usedTokens: 184_000, windowTokens: 200_000, pct: 92, source: 'codex-rollout', measuredAt: postCheckpointAt, sourceEventAt: postCheckpointAt }
    })
    show(codexPane, IDLE_PANE)
    await tick(service)
    assert.deepEqual(commands(codexPane), ['/compact'], 'Codex compact follows its exact written checkpoint')
    assert.equal((await contextLifecycle.getCycle(store(db), cycle.id))?.status, 'command_delivered')
  } finally {
    await cleanup()
  }
})

test('an uncalibrated sample stays visible but issues no cycle', async ctx => {
  const p = pane(7, BUSY_PANE, 'codex')
  const { db, service, cleanup } = await newService(ctx, [p], { mode: 'automatic' })
  try {
    const agent = await boundAgent(service, p, { sessionId: 'sess-uncal', family: 'codex', pct: 97, calibrated: false })
    await tick(service)
    assert.deepEqual(directives(p), [])
    assert.equal((await contextLifecycle.listOpenCycles(store(db), WS)).filter((c) => c.agentId === agent.id).length, 0)
  } finally {
    await cleanup()
  }
})

test('a pane taken over after acknowledgement never receives the command', async ctx => {
  const p = pane(8)
  const { db, service, cleanup } = await newService(ctx, [p], { mode: 'automatic' })
  try {
    const agent = await boundAgent(service, p, { sessionId: 'sess-takeover', pct: 93 })
    await tick(service)
    const cycle = await onlyCycle(db, agent.id)
    assert.equal((await checkpointAndAcknowledge(service, agent.id, 'sess-takeover', cycle.id)).ok, true)
    // Another registration took the pane over between acknowledgement and execution.
    db.getAdapter().requireSqlite().prepare("UPDATE terminal_bindings SET status = 'replaced' WHERE agent_id = ?").run(agent.id)
    show(p, IDLE_PANE)
    await tick(service)
    assert.deepEqual(commands(p), [])
    const superseded = await contextLifecycle.getCycle(store(db), cycle.id)
    assert.equal(superseded?.status, 'superseded')
    assert.equal(superseded?.lastOutcome, 'superseded:identity_or_binding_changed')
  } finally {
    await cleanup()
  }
})

test('switching a family to disabled after acknowledgement wins over the acknowledged cycle', async ctx => {
  const p = pane(9)
  const { db, service, cleanup } = await newService(ctx, [p], { mode: 'automatic' })
  try {
    const agent = await boundAgent(service, p, { sessionId: 'sess-switch', pct: 93 })
    await tick(service)
    const cycle = await onlyCycle(db, agent.id)
    assert.equal((await checkpointAndAcknowledge(service, agent.id, 'sess-switch', cycle.id)).ok, true)
    await service.updateWorkspaceContextPolicyAsync(WS, { families: { claude: { mode: 'disabled' } } })
    show(p, IDLE_PANE)
    await tick(service)
    assert.deepEqual(commands(p), [])
    assert.equal((await contextLifecycle.getCycle(store(db), cycle.id))?.lastOutcome, 'superseded:family_disabled')
    const checks = (await service.memoryConsistencyChecks(WS)).checks
    assert.equal(checks.filter((check) => check.kind === 'context_lifecycle_awaiting_operator').length, 0, 'disabled leaves no operator item')
  } finally {
    await cleanup()
  }
})

test('disabling a family retires its existing operator item and any unanswered directive', async ctx => {
  const waitingPane = pane(11)
  const pendingPane = pane(12)
  const { db, service, cleanup } = await newService(ctx, [waitingPane, pendingPane])
  try {
    const waitingAgent = await boundAgent(service, waitingPane, { sessionId: 'sess-disable-waiting', pct: 93 })
    const pendingAgent = await boundAgent(service, pendingPane, { sessionId: 'sess-disable-pending', pct: 93 })
    await tick(service)
    const waiting = await onlyCycle(db, waitingAgent.id)
    const pending = await onlyCycle(db, pendingAgent.id)
    assert.equal((await checkpointAndAcknowledge(service, waitingAgent.id, 'sess-disable-waiting', waiting.id)).ok, true)
    show(waitingPane, IDLE_PANE)
    await tick(service)
    assert.equal((await contextLifecycle.getCycle(store(db), waiting.id))?.status, 'awaiting_operator')
    const operatorItems = async () => (await service.memoryConsistencyChecks(WS)).checks
      .filter((check) => check.kind === 'context_lifecycle_awaiting_operator')
    assert.equal((await operatorItems()).length, 1)

    await service.updateWorkspaceContextPolicyAsync(WS, { families: { claude: { mode: 'disabled' } } })
    await tick(service)
    for (const cycle of [waiting, pending]) {
      const after = await contextLifecycle.getCycle(store(db), cycle.id)
      assert.equal(after?.status, 'superseded')
      assert.equal(after?.lastOutcome, 'superseded:family_disabled')
    }
    assert.equal((await operatorItems()).length, 0, 'disabled leaves no operator item (c5e356b1)')
    assert.deepEqual(commands(waitingPane), [])
  } finally {
    await cleanup()
  }
})

test('an acknowledged manual reset stays pending after 24 hours without another checkpoint', async ctx => {
  const p = pane(10)
  const { db, service, cleanup } = await newService(ctx, [p])
  try {
    const agent = await boundAgent(service, p, { sessionId: 'sess-expire', pct: 93 })
    await tick(service)
    const cycle = await onlyCycle(db, agent.id)
    assert.equal((await checkpointAndAcknowledge(service, agent.id, 'sess-expire', cycle.id)).ok, true)
    await tick(service)
    assert.equal((await contextLifecycle.getCycle(store(db), cycle.id))?.status, 'awaiting_operator')
    const dayAgo = new Date(Date.now() - contextLifecycle.AWAITING_OPERATOR_TTL_MS - 60_000).toISOString()
    db.getAdapter().requireSqlite().prepare('UPDATE context_lifecycle_cycles SET acknowledged_at = ? WHERE id = ?').run(dayAgo, cycle.id)
    await tick(service)
    const expired = await contextLifecycle.getCycle(store(db), cycle.id)
    assert.equal(expired?.status, 'awaiting_operator')
    assert.equal(expired?.lastOutcome, 'awaiting_operator:advisory_mode')
  } finally {
    await cleanup()
  }
})

test('when no cycle can be bound the directive is honest about it (0c175ed7)', async ctx => {
  const delivered: string[] = []
  const outcomes: string[] = []
  const agent = { id: 'a1', family: 'claude', status: 'active' } as never
  const binding = {
    id: 'b1', workspaceId: WS, agentId: 'a1', status: 'live', createdAt: 'x', updatedAt: 'x',
    contextUsage: { pct: 93, source: 'claude-transcript', measuredAt: 'x' }
  } as never
  await evaluateAndInjectContextPolicyAsync({
    now: () => Date.now(),
    getLastDirective: () => undefined,
    setLastDirective: () => {},
    // A lifecycle store that cannot bind a cycle, as for a binding with no runtime session.
    lifecycle: {
      openCycles: [],
      createCycleAsync: async () => null,
      markDeliveredAsync: async () => { throw new Error('nothing to mark') },
      supersedeAsync: async () => {},
      recordOutcomeAsync: async () => {}
    },
    injectCompactDirectiveAsync: async ({ prompt }) => { delivered.push(prompt); return { ok: true } },
    recordCompactDirectiveEventAsync: async ({ outcome }) => { outcomes.push(outcome) }
  }, { workspace: { metadata: { contextPolicy: { mode: 'automatic' } }, leadAgentId: undefined }, bindings: [binding], agents: [agent] })
  assert.equal(delivered.length, 1)
  assert.match(delivered[0], /No lifecycle cycle: await operator reset/)
  assert.doesNotMatch(delivered[0], /contextLifecycleCycleId|runtime then runs/)
  assert.deepEqual(outcomes, ['sent:no_cycle'])
})

test('automatic clear at a task boundary: /clear after the checkpoint, then one re-onboarding nudge', async ctx => {
  const p = pane(12, IDLE_PANE)
  const { db, service, cleanup } = await newService(ctx, [p], { mode: 'automatic' })
  try {
    const agent = await boundAgent(service, p, { sessionId: 'sess-clear', pct: 52 })
    // Only terminal contributed work with a persisted handoff permits a clear.
    const task = await service.createTaskAsync({
      listId: `work::workspace-${WS}`,
      title: 'Handed-off work',
      status: 'ready',
      metadata: {
        workspaceId: WS, acceptanceCriteria: ['ac'], testPlan: ['tp'], requiredRoles: ['dev'],
        assignedAgentId: agent.id, handoff: 'implementation handed off with evidence'
      }
    })
    assert.ok(task)
    // Seed the completed contribution as historical fixture data; creation itself stays ready-only.
    db.raw().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(task.id)
    await tick(service)
    const cycle = await onlyCycle(db, agent.id)
    assert.equal(cycle.action, 'clear')
    assert.match(directives(p, 'clear')[0], /Await runtime \/clear, then c\.$/)
    assert.equal((await checkpointAndAcknowledge(service, agent.id, 'sess-clear', cycle.id, 'clear')).ok, true)

    show(p, IDLE_PANE)
    await tick(service)
    assert.deepEqual(commands(p), ['/clear'])
    assert.equal((await contextLifecycle.getCycle(store(db), cycle.id))?.status, 'command_delivered')

    await tick(service)
    const nudges = p.delivered.filter((text) => text.startsWith('codorq-wake: automated recovery after a task-boundary clear'))
    assert.equal(nudges.length, 1, 'the cleared pane is re-onboarded exactly once')
    assert.equal((await contextLifecycle.getCycle(store(db), cycle.id))?.status, 'completed')
  } finally {
    await cleanup()
  }
})

test('the service refuses an acknowledgement when no per-agent checkpoint exists (815517c0)', async ctx => {
  const p = pane(13)
  const { db, service, cleanup } = await newService(ctx, [p], { mode: 'automatic' })
  try {
    const agent = await boundAgent(service, p, { sessionId: 'sess-no-checkpoint', pct: 93 })
    await tick(service)
    const cycle = await onlyCycle(db, agent.id)
    const refused = await service.acknowledgeContextLifecycleCycleAsync({
      cycleId: cycle.id, workspaceId: WS, agentId: agent.id, runtimeSessionId: 'sess-no-checkpoint', action: 'compact'
    })
    assert.deepEqual(refused, { ok: false, reason: 'no_written_checkpoint' })
    const wrongSession = await service.acknowledgeContextLifecycleCycleAsync({
      cycleId: cycle.id, workspaceId: WS, agentId: agent.id, runtimeSessionId: 'sess-elsewhere', action: 'compact'
    })
    assert.deepEqual(wrongSession, { ok: false, reason: 'no_current_binding_for_session' })
    assert.equal((await contextLifecycle.getCycle(store(db), cycle.id))?.status, 'pending')
  } finally {
    await cleanup()
  }
})

test('a directive a busy pane never received is retried under the same cycle, not a new one', async ctx => {
  const p = pane(14)
  const { db, service, cleanup } = await newService(ctx, [p], { mode: 'automatic' })
  try {
    // Below hard, a directive waits for a quiet pane instead of overriding the busy gate.
    const agent = await boundAgent(service, p, { sessionId: 'sess-retry', pct: 70 })
    await tick(service)
    await tick(service)
    const pendingRows = db.getAdapter().requireSqlite().prepare('SELECT id, delivered_at FROM context_lifecycle_cycles WHERE agent_id = ?').all(agent.id) as Array<{ id: string; delivered_at: string | null }>
    assert.equal(pendingRows.length, 1, 'busy ticks do not burn a cycle each')
    assert.equal(pendingRows[0].delivered_at, null)
    assert.deepEqual(directives(p), [], 'nothing was pasted into the busy pane')

    show(p, IDLE_PANE)
    await tick(service)
    assert.equal(directives(p).length, 1)
    assert.deepEqual(p.submitKeys, ['C-m'])
    assert.match(directives(p)[0], new RegExp(pendingRows[0].id), 'the retried directive names the original cycle')
    assert.ok((await onlyCycle(db, agent.id)).deliveredAt, 'a new Claude turn confirms the one submission')
    const rows = db.getAdapter().requireSqlite().prepare('SELECT id FROM context_lifecycle_cycles WHERE agent_id = ?').all(agent.id)
    assert.equal(rows.length, 1)
  } finally {
    await cleanup()
  }
})

test('a complete long Claude advisory instruction is submitted once with joined soft wraps and exact ownership', () => {
  // The pre-94088f41 directive, kept as a long soft-wrapped instruction for the verifier.
  const id = 'fff00000-0000-4000-8000-000000000001'
  const prompt = `codorq-compact: context at 58% (lifecycle cycle ${id}) — persist continuation state: call capture_checkpoint with activeTaskId/status/nextSteps, actorAgentId set to your CODORQ_AGENT_ID, contextLifecycleCycleId "${id}" and contextLifecycleAction "compact", plus memory_post_status (active task, decisions, next steps). Check that it answers perAgentCheckpoint:"written" and contextLifecycle.status "ready"; anything else means the checkpoint will not be re-injected or the cycle was refused. Running /compact for this pane is the operator's action, not yours: do not attempt a slash command, say in one line that you are checkpointed, then continue.`
  assert.ok(prompt.length > 500)
  const p = pane(29, IDLE_PANE)
  const deliver = (target: Pane) => sendTextToTargetWithEnterVerification(paneIdOf(target.pane), prompt, fleet([target]), {
    family: 'claude', claudeCheckpointInstruction: true, settleMs: 0
  })
  assert.equal(deliver(p).status, 'delivered')
  assert.deepEqual(p.delivered, [prompt])
  assert.deepEqual(p.submitKeys, ['C-m'])

  const preexisting = pane(29, checkpointFrame([`❯ ${prompt}`]))
  assert.throws(() => deliver(preexisting), (error: unknown) => error instanceof TmuxDeliveryFailed &&
    error.diagnostic.reason === 'target_claude_composer_occupied')
  assert.deepEqual(preexisting.delivered, [])
  assert.deepEqual(preexisting.submitKeys, [])

  const busyAfterPaste = pane(29, IDLE_PANE)
  busyAfterPaste.checkpointFrame = input => checkpointFrame([`❯ ${input}`], '✻ Working…')
  assert.throws(() => deliver(busyAfterPaste), (error: unknown) => error instanceof TmuxDeliveryFailed &&
    error.diagnostic.reason === 'target_busy_before_submit')
  assert.deepEqual(busyAfterPaste.submitKeys, [])

  for (const changedFrame of [
    (input: string) => checkpointFrame(['  ↑ 8 more lines', ...wrapCheckpointPrompt(input).slice(-2)]),
    (input: string) => checkpointFrame([...wrapCheckpointPrompt(input), '  preserve my draft']),
    (input: string) => checkpointFrame([`❯ ${input} preserve my draft`])
  ]) {
    const changed = pane(29, IDLE_PANE)
    changed.checkpointFrame = changedFrame
    assert.throws(() => deliver(changed), (error: unknown) => error instanceof TmuxDeliveryFailed &&
      error.diagnostic.reason === 'prompt_insertion_unverified')
    assert.deepEqual(changed.delivered, [prompt])
    assert.deepEqual(changed.submitKeys, [])
  }

  // Accepted limit of the composer classifier: typed trailing-only spaces are
  // indistinguishable from right padding, so this frame reads as the exact prompt.
  const trailingSpace = pane(29, IDLE_PANE)
  trailingSpace.checkpointFrame = input => checkpointFrame([`❯ ${input} `])
  assert.equal(deliver(trailingSpace).status, 'delivered')
  assert.deepEqual(trailingSpace.delivered, [prompt])
  assert.deepEqual(trailingSpace.submitKeys, ['C-m'])

  // An alternate-screen pane keeps Claude's own composer wrap rows apart under capture-pane -J.
  const hardWrapped = pane(29, IDLE_PANE)
  hardWrapped.checkpointFrame = input => checkpointFrame(wrapCheckpointPrompt(input))
  assert.ok(wrapCheckpointPrompt(prompt).length > 1)
  assert.equal(deliver(hardWrapped).status, 'delivered')
  assert.deepEqual(hardWrapped.submitKeys, ['C-m'])

  const edited = pane(29, IDLE_PANE)
  let pastedFrames = 0
  edited.checkpointFrame = input => checkpointFrame([`❯ ${++pastedFrames === 1 ? input : `${input} /mcp`}`])
  assert.throws(() => deliver(edited), (error: unknown) => error instanceof TmuxDeliveryFailed &&
    error.diagnostic.reason === 'prompt_ownership_changed')
  assert.deepEqual(edited.delivered, [prompt])
  assert.deepEqual(edited.submitKeys, [])

  const moved = pane(29, IDLE_PANE)
  const runner = fleet([moved])
  assert.throws(() => sendTextToTargetWithEnterVerification(`${moved.name}:${moved.win}.${moved.pane}`, prompt, args =>
    args.at(-1) === '#{pane_id}' && moved.pendingPaste
      ? { status: 0, stdout: paneIdOf(30), stderr: '' }
      : runner(args), {
    family: 'claude', claudeCheckpointInstruction: true, expectedCheckpointPaneId: paneIdOf(moved.pane), settleMs: 0
  }), (error: unknown) => error instanceof TmuxDeliveryFailed && error.diagnostic.reason === 'target_identity_changed')
  assert.deepEqual(moved.delivered, [prompt])
  assert.deepEqual(moved.submitKeys, [])
})

test('an offscreen Claude compact instruction keeps one pending cycle until the exact advisory acknowledgement', async ctx => {
  const p = pane(30, IDLE_PANE)
  p.checkpointFrame = input => checkpointFrame(['  ↑ 3 more lines', ...wrapCheckpointPrompt(input).slice(-2)])
  const { db, service } = await newService(ctx, [p], { mode: 'advisory', cooldownMinutes: 0 })
  const sessionId = 'sess-scrolled-compact'
  const agent = await boundAgent(service, p, { sessionId, pct: 58 })
  await tick(service)
  const cycle = await onlyCycle(db, agent.id)
  assert.equal(cycle.status, 'pending')
  assert.equal(cycle.lastOutcome, 'deferred:prompt_insertion_unverified')
  assert.equal(cycle.instructionReserved, true, 'an ambiguous paste keeps the durable attempt')
  assert.equal(cycle.deliveredAt, undefined)
  assert.match(directives(p)[0], /Await operator reset/)
  assert.equal(directives(p).length, 1)
  assert.deepEqual(p.submitKeys, [])

  await tick(service)
  show(p, IDLE_PANE)
  await tick(service)
  assert.equal(directives(p).length, 1, 'even a later empty frame does not authorize another paste')
  assert.equal((await onlyCycle(db, agent.id)).id, cycle.id)
  assert.deepEqual(p.submitKeys, [])

  assert.equal((await checkpointAndAcknowledge(service, agent.id, sessionId, cycle.id)).ok, true)
  await tick(service)
  const waiting = await onlyCycle(db, agent.id)
  assert.equal(waiting.id, cycle.id)
  assert.equal(waiting.status, 'awaiting_operator')
  assert.ok(waiting.acknowledgedAt)
  assert.equal(waiting.deliveredAt, undefined, 'a checkpoint ACK cannot backfill a terminal delivery')
  assert.equal(waiting.completedAt, undefined)
  assert.deepEqual(commands(p), [])
  assert.deepEqual(p.submitKeys, [])
})

// Task 94088f41 (2026-11-21 05:51 UTC, pane %81). The directive was pasted, both paste checks
// stayed pending because Claude clipped the composer under "↑ 1 more", and the verifier correctly
// refused to press Enter. Nothing told anyone; the operator found the stranded text 20 minutes later.
test('a clipped, unverified lifecycle directive raises one alert naming the pane and the prompt', async ctx => {
  const p = pane(32, IDLE_PANE)
  p.checkpointFrame = input => checkpointFrame(['  ↑ 1 more', ...wrapCheckpointPrompt(input).slice(1)])
  const { db, service } = await newService(ctx, [p], { mode: 'automatic', cooldownMinutes: 0 })
  const agent = await boundAgent(service, p, { sessionId: 'sess-stranded-compact', pct: 58 })
  const alerts = () => ['lead', 'instructions'].flatMap(topic => service.listChannelHistory(`workspace/${WS}/${topic}`, 50))
    .filter(row => (row.metadata as Record<string, unknown> | undefined)?.kind === 'stranded_lifecycle_directive')
  await tick(service)
  const cycle = await onlyCycle(db, agent.id)
  assert.equal(cycle.lastOutcome, 'deferred:prompt_insertion_unverified', 'the clipped-frame refusal stays in place')
  assert.equal(directives(p).length, 1)
  assert.deepEqual(p.submitKeys, [], 'the stranded text is never submitted')

  assert.equal(alerts().length, 1)
  const metadata = alerts()[0].metadata as Record<string, unknown>
  assert.equal(metadata.agentId, agent.id)
  assert.equal(metadata.cycleId, cycle.id)
  assert.equal(metadata.target, `tns-codorq-lifecycle:0.32`)
  assert.equal(metadata.prompt, directives(p)[0])
  assert.ok(alerts()[0].message.includes(directives(p)[0]), 'the alert quotes the stranded directive')
  assert.match(alerts()[0].message, /leave that text in place/)

  await tick(service)
  await tick(service)
  assert.equal(alerts().length, 1, 'one alert per stranded cycle')
  assert.equal(directives(p).length, 1)
  assert.deepEqual(p.submitKeys, [])
})

test('an interrupted Claude instruction claim blocks a later scheduler tick before it writes', async ctx => {
  const p = pane(31)
  const { db, service } = await newService(ctx, [p], { mode: 'advisory', cooldownMinutes: 0 })
  const agent = await boundAgent(service, p, { sessionId: 'sess-interrupted-compact', pct: 58 })
  await tick(service)
  const cycle = await onlyCycle(db, agent.id)
  assert.equal(cycle.instructionReserved, undefined, 'a no-write refusal releases its claim')
  assert.ok(await contextLifecycle.claimCycleInstruction(store(db), cycle), 'another process claims before attempting the paste')

  show(p, IDLE_PANE)
  await tick(service)
  const pending = await onlyCycle(db, agent.id)
  assert.equal(pending.id, cycle.id)
  assert.equal(pending.instructionReserved, true)
  assert.equal(pending.lastOutcome, 'checkpoint_instruction_reserved')
  assert.equal(pending.deliveredAt, undefined)
  assert.deepEqual(directives(p), [])
  assert.deepEqual(p.submitKeys, [])
})

test('uncertain lifecycle delivery is fenced durably across ticks and restarts, without claiming a checkpoint', async ctx => {
  for (const reason of ['delivery_failed', 'prompt_unsubmitted', 'prompt_consumed_without_submitted_turn', 'prompt_insertion_unverified', 'prompt_ownership_unverified', 'prompt_ownership_changed', 'delivery_write_failed', 'delivery_verification_failed']) {
    let cycle: ContextLifecycleCycleView | null = null
    let injections = 0
    let creates = 0
    const agent = { id: 'a-failed', family: 'codex', status: 'active', sessionId: 's-failed' } as never
    const binding = { id: 'b-failed', workspaceId: WS, agentId: 'a-failed', sessionId: 's-failed', status: 'live',
      contextUsage: { pct: 78, calibrated: true }, createdAt: 'x', updatedAt: 'x' } as never
    const run = async () => evaluateAndInjectContextPolicyAsync({
      now: () => Date.now(), getLastDirective: () => undefined, setLastDirective: () => {},
      lifecycle: {
        // Rebuilt from persisted state on each tick, not an in-memory cooldown.
        openCycles: cycle ? [cycle] : [],
        createCycleAsync: async () => {
          creates++
          cycle = { id: 'cycle-failed', agentId: 'a-failed', bindingId: 'b-failed', sessionId: 's-failed',
            family: 'codex', action: 'compact', pct: 78,
            issuedAt: new Date().toISOString(), status: 'pending' }
          return cycle
        },
        markDeliveredAsync: async () => { assert.fail('a failed send is not delivered') },
        supersedeAsync: async () => { assert.fail('do not manufacture a new cycle on each tick') },
        recordOutcomeAsync: async (_id, outcome) => { cycle!.lastOutcome = outcome }
      },
      injectCompactDirectiveAsync: async () => { injections++; return { ok: false, reason } },
      recordCompactDirectiveEventAsync: async () => {}
    }, { workspace: { metadata: {} }, bindings: [binding], agents: [agent] })
    await run()
    await run()
    await run()
    assert.equal(injections, 1, reason)
    assert.equal(creates, 1, reason)
    const persisted = cycle! as ContextLifecycleCycleView
    assert.equal(persisted.status, 'pending', 'still eligible for a real checkpoint acknowledgement')
    const checks = deriveContextLifecycleChecks({ cycles: [persisted], agents: [{ id: 'a-failed', displayName: 'failed' }], nowMs: Date.now() })
    assert.equal(checks.length, 1)
    assert.match(checks[0].title, /Inspect lifecycle delivery/)
    assert.match(checks[0].detail, /not a written checkpoint/)
    assert.doesNotMatch(checks[0].title, /Run \/compact/)
    assert.deepEqual(deriveContextLifecycleChecks({ cycles: [{ ...persisted, status: 'superseded' }], agents: [], nowMs: Date.now() }), [])
  }
})
