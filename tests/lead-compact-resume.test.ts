process.env.NODE_ENV = 'test'
import test, { after, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import * as contextLifecycle from '../src/core/context-lifecycle.js'
import { readLeadWakeSlot, beginLeadWakeDelivery, finishLeadWake, reserveLeadWake } from '../src/core/lead-wake-cadence.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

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

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

const jsonl = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n')

function codexScreen(options: { draft?: string; busy?: boolean; modal?: boolean; pasted?: string } = {}): string {
  if (options.modal) {
    return [
      'Approve command execution?',
      '› 1. Allow once',
      '  2. Deny'
    ].join('\n')
  }
  const lines = ['• Compacted context']
  if (options.busy) lines.push('• Working (12s • esc to interrupt)')
  const composer = options.pasted ?? options.draft ?? 'Write tests for @filename'
  lines.push(`› ${composer}`)
  lines.push('  GPT-5.4 high · Context 25% used · ~/work/ws')
  return lines.join('\n')
}

let fixtureRoot: string | undefined
const cleanups: Array<() => Promise<void>> = []
after(async () => {
  for (const cleanup of cleanups) await cleanup()
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true })
})

async function createCodexLeadFixture(ctx: TestContext, wsId: string, options: {
  startMs?: number
  leadRoles?: Array<'lead' | 'dev'>
  makeLead?: boolean
  backgroundTimersDisabled?: boolean
  wakeLeadDebounceMs?: number
  enableTimers?: boolean
  wakeReadyLowWatermark?: number
} = {}) {
  const startMs = options.startMs ?? 1_802_000_000_000
  if (options.enableTimers !== false) ctx.mock.timers.enable({ apis: ['Date'], now: startMs })
  fixtureRoot ??= mkdtempSync(join(tmpdir(), 'codorq-lead-compact-resume-'))
  const dataDir = mkdtempSync(join(fixtureRoot, `${wsId}-`))
  const rolloutPath = join(dataDir, 'rollout-current.jsonl')
  const pane = {
    draft: undefined as string | undefined,
    busy: false,
    modal: false,
    unreadable: false,
    pasted: undefined as string | undefined,
    submitted: [] as string[]
  }
  const buffers = new Map<string, string>()
  const tmuxCalls: string[][] = []
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([
    { id: '%940001', session: `tns-${wsId}`, family: 'codex', index: 1 }
  ])
  const runner = (args: readonly string[]) => {
    tmuxCalls.push([...args])
    const evidence = provider.evidence(args)
    if (evidence) return evidence
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { status: 0, stdout: 'codex\n', stderr: '' }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_id}')) {
      return { status: 0, stdout: '%940001\n', stderr: '' }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_width}')) {
      return { status: 0, stdout: '160\n', stderr: '' }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_height}')) {
      return { status: 0, stdout: '40\n', stderr: '' }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) {
      return { status: 0, stdout: '0\n', stderr: '' }
    }
    if (args[0] === 'list-panes') {
      return {
        status: 0,
        stdout: `%940001\ttns-${wsId}\t0\t1\tcodex pane\t/tmp/${wsId}\tcodex\n`,
        stderr: ''
      }
    }
    if (args[0] === 'set-buffer') {
      buffers.set(args[2], args[args.length - 1])
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'paste-buffer') {
      pane.pasted = buffers.get(args[args.indexOf('-b') + 1]) ?? ''
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) {
      if (pane.pasted) pane.submitted.push(pane.pasted)
      pane.pasted = undefined
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      if (pane.unreadable) return { status: 1, stdout: '', stderr: 'pane unreadable' }
      return { status: 0, stdout: codexScreen(pane), stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    dataDir,
    backgroundTimersDisabled: options.backgroundTimersDisabled ?? true,
    wakeLeadDebounceMs: options.wakeLeadDebounceMs ?? 0,
    wakeAckTimeoutMs: 1,
    wakeInputRecheckDelayMs: 1,
    wakeLeadFloorMs: 30_000,
    wakeLeadCooldownMs: 30_000,
    wakeReadyLowWatermark: options.wakeReadyLowWatermark,
    contextResetCodexSessionsRoot: dataDir,
    contextResetOpenFiles: () => [{
      path: rolloutPath,
      device: statSync(rolloutPath).dev,
      inode: statSync(rolloutPath).ino
    }],
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: runner
  })
  provider.bindStartup(service)
  cleanups.push(async () => {
    await service.close()
    await db.close()
  })

  service.upsertWorkspace({
    id: wsId,
    title: wsId,
    paths: [`/tmp/${wsId}`],
    metadata: {
      routineLeadWakeEnabled: true,
      leadWakeIntervalSec: 30,
      contextPolicy: { mode: 'automatic', leadSoftPct: 75, hardPct: 95 }
    }
  })
  const roles = options.leadRoles ?? ['lead']
  const agent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'codex',
    roles,
    sessionId: 'sess-codex',
    model: 'gpt-5.4'
  })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'sess-codex',
    tmuxSessionName: `tns-${wsId}`,
    primaryWindowIndex: 0,
    primaryPaneId: '%940001'
  })
  if (options.makeLead !== false) {
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: agent.id,
      actorAgentId: agent.id,
      trigger: 'manual',
      leadState: 'locked'
    })
  }
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: 'sess-codex',
    tmuxSessionName: `tns-${wsId}`,
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })
  const binding = (await service.getTerminalBinding(agent.id, wsId))!
  const stalePast = new Date(startMs - 5_000).toISOString()
  db.raw().prepare('UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?').run(stalePast, stalePast, agent.id)
  db.raw().prepare("UPDATE terminal_bindings SET status = 'live', last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?").run(stalePast, stalePast, agent.id)
  await service.upsertTaskList({ id: `work::workspace-${wsId}`, title: `work::workspace-${wsId}` })
  ;(service as any).invalidateCaches(wsId)

  const createCompactCycle = async (status: contextLifecycle.ContextLifecycleStatus = 'command_delivered', issuedOffsetMs = -2_000) => {
    const store = { adapter: db.getAdapter() }
    const cycle = await contextLifecycle.createCycle(store, {
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-codex',
      bindingId: binding.id,
      tmuxPaneId: '%940001',
      family: 'codex',
      action: 'compact',
      mode: 'automatic',
      threshold: 75,
      pct: 82
    })
    const issuedIso = new Date(Date.now() + issuedOffsetMs).toISOString()
    db.raw().prepare('UPDATE context_lifecycle_cycles SET issued_at = ? WHERE id = ?').run(issuedIso, cycle.id)
    if (status !== 'pending') {
      await contextLifecycle.transitionCycle(store, cycle.id, ['pending'], status, 'fixture', {
        acknowledgedAt: new Date(Date.now() + issuedOffsetMs + 200).toISOString(),
        checkpointAt: new Date(Date.now() + issuedOffsetMs + 200).toISOString()
      })
    }
    return (await contextLifecycle.getCycle(store, cycle.id))!
  }

  const writeCompactRollout = (observedAtMs: number) => {
    writeFileSync(rolloutPath, jsonl(
      { type: 'session_meta', payload: { id: 'sess-codex' } },
      { type: 'compacted', timestamp: new Date(observedAtMs).toISOString(), payload: { message: 'compact summary' } }
    ))
  }

  const pasteCount = () => tmuxCalls.filter((args) => args[0] === 'paste-buffer').length
  const submitCount = () => pane.submitted.length
  const runIdle = async () => {
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    await tick()
    while ((service as any).activeLeadWakeFlushes > 0) await tick(5)
  }
  const boundClient = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    dataDir,
    backgroundTimersDisabled: true,
    schedulerDisabled: true,
    mcpRuntimeSessionId: 'sess-codex',
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: runner
  })
  cleanups.push(async () => {
    await boundClient.close()
  })
  const verifiedCheckIn = async (channelLimit = 10) => {
    const res = await boundClient.workspaceMyWork(wsId, agent.id, channelLimit, { callerVerified: true })
    ;(service as any).invalidateCaches(wsId)
    return res
  }

  return {
    startMs,
    db,
    service,
    s: service as any,
    wsId,
    agent,
    binding,
    pane,
    rolloutPath,
    tmuxCalls,
    createCompactCycle,
    writeCompactRollout,
    pasteCount,
    submitCount,
    runIdle,
    verifiedCheckIn
  }
}

test('regular Codex compact with verified native receipt queues one lead continuation, defers on user draft, retries on eligible cadence, and resolves on verified check-in without acking unread messages', async (ctx) => {
  const start = 1_802_000_000_000
  const f = await createCodexLeadFixture(ctx, 'ws-compact-replay', { startMs: start })
  const s = f.s

  // Pre-compact checkpoint activity + prior acknowledged wake within activity/cooldown window.
  const preCompactAt = new Date(start - 10_000).toISOString()
  f.db.raw().prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?').run(
    JSON.stringify({ lastWorkActivityAt: preCompactAt }),
    f.agent.id
  )
  s.invalidateCaches(f.wsId)
  const scope = { workspaceId: f.wsId, agentId: f.agent.id, sessionId: 'sess-codex' }
  const preWake = await reserveLeadWake(f.db.getAdapter(), {
    ...scope, now: start - 12_000, cooldownMs: 30_000, attentionOnly: false,
    fingerprint: 'fp-pre', taskId: 'workspace-event', reason: 'pre-compact'
  })
  assert.ok('token' in preWake)
  assert.equal(await beginLeadWakeDelivery(f.db.getAdapter(), scope, { token: preWake.token, now: start - 11_000, fingerprint: 'fp-pre' }), true)
  await finishLeadWake(f.db.getAdapter(), scope, { token: preWake.token, delivered: true, now: start - 11_000, fingerprint: 'fp-pre' })
  await f.verifiedCheckIn(10)
  assert.equal((await readLeadWakeSlot(f.db.getAdapter(), scope))?.state, 'acknowledged')
  s.lastLeadWakeTimes.set(`${f.wsId}::${f.agent.id}`, start - 5_000)

  // Actionable work + unread lead channel message.
  f.db.raw().prepare(
    "INSERT INTO tasks (id, list_id, title, status, priority, metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'ready', 1, ?, ?, ?)"
  ).run('task-actionable-1', `work::workspace-${f.wsId}`, 'Ship fix', JSON.stringify({
    workspaceId: f.wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP']
  }), preCompactAt, preCompactAt)
  await f.s.ensureControlTopicAsync(`workspace/${f.wsId}/lead`, f.wsId)
  await f.service.addMessageAsync({
    sessionId: `workspace/${f.wsId}/lead`,
    role: 'worker',
    content: 'Unprocessed lead channel item before compact',
    metadata: { type: 'instruction', audience: [{ type: 'role', role: 'lead' }] }
  })

  // Advance clock past pre-compact check-in so native compact observedAt > lastWorkActivityAt.
  ctx.mock.timers.tick(1_000)
  const cycle = await f.createCompactCycle('command_delivered', -1_500)
  const observedAtMs = Date.now() - 100
  f.writeCompactRollout(observedAtMs)

  // User draft sits in composer before first eligible delivery.
  f.pane.draft = 'unfinished operator note'
  const observed = await f.service.observeContextResetAsync({
    workspaceId: f.wsId,
    agentId: f.agent.id,
    sessionId: 'sess-codex',
    source: 'native_boundary',
    action: 'compact',
    sourcePath: f.rolloutPath
  })
  assert.deepEqual(observed, { ok: true, completedCycleIds: [cycle.id] })
  const slotAfterReset = await readLeadWakeSlot(f.db.getAdapter(), scope)
  assert.equal(slotAfterReset?.state, 'attention', 'one durable continuation intent queued')
  assert.equal(f.pasteCount(), 0)
  assert.equal(f.submitCount(), 0)

  // First eligible scheduler tick sees user draft -> refuses without writing input, preserves attention intent.
  await f.runIdle()
  assert.equal(f.pasteCount(), 0, 'user draft blocks input write')
  assert.equal(f.submitCount(), 0)
  assert.equal((await readLeadWakeSlot(f.db.getAdapter(), scope))?.state, 'attention')
  assert.equal(s.leadWakeRefusals.get(`${f.wsId}::${f.agent.id}`)?.reason, 'user_input_present')

  // Duplicate reset receipt produces no extra wake.
  const duplicate = await f.service.observeContextResetAsync({
    workspaceId: f.wsId,
    agentId: f.agent.id,
    sessionId: 'sess-codex',
    source: 'native_boundary',
    action: 'compact',
    sourcePath: f.rolloutPath
  })
  assert.deepEqual(duplicate, { ok: true, completedCycleIds: [] })

  // Inside cooldown: even clearing draft waits for eligible cadence.
  ctx.mock.timers.tick(5_000)
  f.pane.draft = undefined
  await f.runIdle()
  assert.equal(f.submitCount(), 0, 'inside retry cadence wait')

  // Advance past cooldown (30_000ms) -> delivers ONE continuation.
  ctx.mock.timers.tick(30_000)
  await f.runIdle()
  assert.equal(f.submitCount(), 1, 'exactly one continuation submitted once eligible')
  assert.equal((await readLeadWakeSlot(f.db.getAdapter(), scope))?.state, 'pending')

  // Later ticks do not duplicate while pending.
  ctx.mock.timers.tick(35_000)
  await f.runIdle()
  assert.equal(f.submitCount(), 1)

  // Verified post-reset work check-in acknowledges the wake WITHOUT acknowledging unread message bodies.
  const checkIn = await f.verifiedCheckIn(10)
  assert.equal(checkIn.ok, true)
  assert.equal((await readLeadWakeSlot(f.db.getAdapter(), scope))?.state, 'acknowledged')
  if (checkIn.ok) {
    assert.ok(checkIn.inbox?.items.some((item) => item.message.includes('Unprocessed lead channel item')))
  }
  const secondCheckIn = await f.verifiedCheckIn(10)
  assert.equal(secondCheckIn.ok, true)
  if (secondCheckIn.ok) {
    assert.ok(secondCheckIn.inbox?.items.some((item) => item.message.includes('Unprocessed lead channel item')),
      'unread message body remains unacknowledged without acknowledgeCursor')
  }
})

test('unread lead attention alone queues continuation and coalesces with existing pending attention without acking messages', async (ctx) => {
  const f = await createCodexLeadFixture(ctx, 'ws-compact-unread-only')
  await f.s.ensureControlTopicAsync(`workspace/${f.wsId}/lead`, f.wsId)
  await f.service.addMessageAsync({
    sessionId: `workspace/${f.wsId}/lead`,
    role: 'human',
    content: 'Please review architectural question after compact',
    metadata: { type: 'instruction', audience: [{ type: 'role', role: 'lead' }] }
  })
  const cycle = await f.createCompactCycle('command_delivered')
  f.writeCompactRollout(Date.now() - 50)

  const res = await f.service.observeContextResetAsync({
    workspaceId: f.wsId, agentId: f.agent.id, sessionId: 'sess-codex',
    source: 'native_boundary', action: 'compact', sourcePath: f.rolloutPath
  })
  assert.deepEqual(res.completedCycleIds, [cycle.id])
  const scope = { workspaceId: f.wsId, agentId: f.agent.id, sessionId: 'sess-codex' }
  assert.equal((await readLeadWakeSlot(f.db.getAdapter(), scope))?.state, 'attention')

  await f.runIdle()
  assert.equal(f.submitCount(), 1)
  assert.equal((await readLeadWakeSlot(f.db.getAdapter(), scope))?.state, 'pending')

  // Equivalent already-pending attention case: resets on a second cycle coalesce into existing attention.
  const cycle2 = await f.createCompactCycle('ready', -500)
  await f.verifiedCheckIn(10) // acknowledge first delivery
  // Put slot back into attention to simulate pre-existing deferred lead attention.
  const preRes = await reserveLeadWake(f.db.getAdapter(), {
    ...scope, now: Date.now() + 1000, cooldownMs: 30_000, attentionOnly: true, force: true,
    taskId: 'existing-task', reason: 'Existing deferred attention'
  })
  assert.ok('token' in preRes)
  await finishLeadWake(f.db.getAdapter(), scope, { token: preRes.token, delivered: false, now: Date.now() + 1000 })
  assert.equal((await readLeadWakeSlot(f.db.getAdapter(), scope))?.state, 'attention')

  ctx.mock.timers.tick(100)
  f.writeCompactRollout(Date.now() - 10)
  await f.service.observeContextResetAsync({
    workspaceId: f.wsId, agentId: f.agent.id, sessionId: 'sess-codex',
    source: 'native_boundary', action: 'compact', sourcePath: f.rolloutPath
  })
  const coalesced = await readLeadWakeSlot(f.db.getAdapter(), scope)
  assert.equal(coalesced?.state, 'attention')
  assert.equal(coalesced?.latest_task_id, 'existing-task', 'existing attention metadata preserved on coalesce')
  assert.equal(cycle2.action, 'compact')
})

test('active turn, modal dialog, and temporary delivery refusal defer without writing input then deliver when clear', async (ctx) => {
  for (const [idx, mode] of (['busy', 'modal', 'unreadable'] as const).entries()) {
    const f = await createCodexLeadFixture(ctx, `ws-defer-${mode}`, { enableTimers: idx === 0 })
    f.db.raw().prepare(
      "INSERT INTO tasks (id, list_id, title, status, priority, metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'ready', 1, ?, ?, ?)"
    ).run(`t-${mode}`, `work::workspace-${f.wsId}`, 'Task', JSON.stringify({
      workspaceId: f.wsId, requiredRoles: ['dev']
    }), new Date(f.startMs - 5000).toISOString(), new Date(f.startMs - 5000).toISOString())
    const cycle = await f.createCompactCycle('command_delivered')
    f.writeCompactRollout(Date.now() - 50)

    if (mode === 'busy') f.pane.busy = true
    if (mode === 'modal') f.pane.modal = true
    if (mode === 'unreadable') f.pane.unreadable = true

    const observed = await f.service.observeContextResetAsync({
      workspaceId: f.wsId, agentId: f.agent.id, sessionId: 'sess-codex',
      source: 'native_boundary', action: 'compact', sourcePath: f.rolloutPath
    })
    assert.deepEqual(observed.completedCycleIds, [cycle.id])

    await f.runIdle()
    assert.equal(f.pasteCount(), 0, `${mode}: zero paste writes while deferred`)
    assert.equal(f.submitCount(), 0, `${mode}: zero submits while deferred`)
    const scope = { workspaceId: f.wsId, agentId: f.agent.id, sessionId: 'sess-codex' }
    assert.equal((await readLeadWakeSlot(f.db.getAdapter(), scope))?.state, 'attention')

    f.pane.busy = false
    f.pane.modal = false
    f.pane.unreadable = false
    ctx.mock.timers.tick(35_000)
    await f.runIdle()
    assert.equal(f.submitCount(), 1, `${mode}: delivers one continuation once clear after cadence`)
  }
})

test('active pending wake and prior manual check-in satisfy post-reset continuation without extra wake', async (ctx) => {
  // 1. Active pending wake already exists -> no duplicate wake.
  const f1 = await createCodexLeadFixture(ctx, 'ws-active-pending')
  const scope1 = { workspaceId: f1.wsId, agentId: f1.agent.id, sessionId: 'sess-codex' }
  f1.db.raw().prepare(
    "INSERT INTO tasks (id, list_id, title, status, priority, metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'ready', 1, ?, ?, ?)"
  ).run('t-pend', `work::workspace-${f1.wsId}`, 'Task', JSON.stringify({
    workspaceId: f1.wsId, requiredRoles: ['dev']
  }), new Date(f1.startMs - 5000).toISOString(), new Date(f1.startMs - 5000).toISOString())
  const res1 = await reserveLeadWake(f1.db.getAdapter(), {
    ...scope1, now: Date.now() - 5000, cooldownMs: 30_000, attentionOnly: false,
    taskId: 't-pend', reason: 'earlier pending lead wake'
  })
  assert.ok('token' in res1)
  await beginLeadWakeDelivery(f1.db.getAdapter(), scope1, { token: res1.token, now: Date.now() - 4000 })
  await finishLeadWake(f1.db.getAdapter(), scope1, { token: res1.token, delivered: true, now: Date.now() - 4000 })

  const cycle1 = await f1.createCompactCycle('command_delivered')
  f1.writeCompactRollout(Date.now() - 50)
  const obs1 = await f1.service.observeContextResetAsync({
    workspaceId: f1.wsId, agentId: f1.agent.id, sessionId: 'sess-codex',
    source: 'native_boundary', action: 'compact', sourcePath: f1.rolloutPath
  })
  assert.deepEqual(obs1.completedCycleIds, [cycle1.id])
  const slot1 = await readLeadWakeSlot(f1.db.getAdapter(), scope1)
  assert.equal(slot1?.state, 'pending')
  assert.equal(slot1?.token, res1.token, 'existing pending slot preserved')
  assert.equal(f1.submitCount(), 0)

  // 2. Prior manual check-in after compact -> no wake queued.
  const f2 = await createCodexLeadFixture(ctx, 'ws-prior-checkin', { enableTimers: false })
  const scope2 = { workspaceId: f2.wsId, agentId: f2.agent.id, sessionId: 'sess-codex' }
  f2.db.raw().prepare(
    "INSERT INTO tasks (id, list_id, title, status, priority, metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'ready', 1, ?, ?, ?)"
  ).run('t-ck', `work::workspace-${f2.wsId}`, 'Task', JSON.stringify({
    workspaceId: f2.wsId, requiredRoles: ['dev']
  }), new Date(f2.startMs - 5000).toISOString(), new Date(f2.startMs - 5000).toISOString())
  const cycle2 = await f2.createCompactCycle('command_delivered', -4000)
  const compactAtMs = Date.now() - 2000
  f2.writeCompactRollout(compactAtMs)
  ctx.mock.timers.tick(500)
  // Lead manually runs check-in after compact before reset observation runs.
  await f2.verifiedCheckIn(10)
  const obs2 = await f2.service.observeContextResetAsync({
    workspaceId: f2.wsId, agentId: f2.agent.id, sessionId: 'sess-codex',
    source: 'native_boundary', action: 'compact', sourcePath: f2.rolloutPath
  })
  assert.deepEqual(obs2.completedCycleIds, [cycle2.id])
  assert.equal(await readLeadWakeSlot(f2.db.getAdapter(), scope2), undefined, 'no wake queued after prior post-compact check-in')
  await f2.runIdle()
  assert.equal(f2.submitCount(), 0)
})

test('empty queue, held work, inactive lead, wrong pane/session, ordinary worker, and stale reset produce no wake', async (ctx) => {
  // 1. Empty queue and no independent backlog reminder -> quiet after reset.
  const empty = await createCodexLeadFixture(ctx, 'ws-empty', { wakeReadyLowWatermark: 0 })
  const emptyCycle = await empty.createCompactCycle('command_delivered')
  empty.writeCompactRollout(Date.now() - 50)
  assert.deepEqual((await empty.service.observeContextResetAsync({
    workspaceId: empty.wsId, agentId: empty.agent.id, sessionId: 'sess-codex',
    source: 'native_boundary', action: 'compact', sourcePath: empty.rolloutPath
  })).completedCycleIds, [emptyCycle.id])
  assert.equal(await readLeadWakeSlot(empty.db.getAdapter(), {
    workspaceId: empty.wsId, agentId: empty.agent.id, sessionId: 'sess-codex'
  }), undefined)
  await empty.runIdle()
  assert.equal(empty.submitCount(), 0)

  // 2. Held work (waiting_for_human task only) -> quiet.
  const held = await createCodexLeadFixture(ctx, 'ws-held', { enableTimers: false })
  held.db.raw().prepare(
    "INSERT INTO tasks (id, list_id, title, status, priority, metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'blocked', 1, ?, ?, ?)"
  ).run('t-held', `work::workspace-${held.wsId}`, 'Held', JSON.stringify({
    workspaceId: held.wsId, requiredActor: 'operator', waitingForHumanApprovalId: 'app-1'
  }), new Date(held.startMs - 5000).toISOString(), new Date(held.startMs - 5000).toISOString())
  await held.createCompactCycle('command_delivered')
  held.writeCompactRollout(Date.now() - 50)
  await held.service.observeContextResetAsync({
    workspaceId: held.wsId, agentId: held.agent.id, sessionId: 'sess-codex',
    source: 'native_boundary', action: 'compact', sourcePath: held.rolloutPath
  })
  assert.equal(await readLeadWakeSlot(held.db.getAdapter(), {
    workspaceId: held.wsId, agentId: held.agent.id, sessionId: 'sess-codex'
  }), undefined)

  // 3. Inactive lead (status = 'idle') -> quiet.
  const inactive = await createCodexLeadFixture(ctx, 'ws-inactive-lead', { enableTimers: false })
  inactive.db.raw().prepare(
    "INSERT INTO tasks (id, list_id, title, status, priority, metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'ready', 1, ?, ?, ?)"
  ).run('t-inact', `work::workspace-${inactive.wsId}`, 'Task', JSON.stringify({
    workspaceId: inactive.wsId, requiredRoles: ['dev']
  }), new Date(inactive.startMs - 5000).toISOString(), new Date(inactive.startMs - 5000).toISOString())
  await inactive.createCompactCycle('command_delivered')
  inactive.writeCompactRollout(Date.now() - 50)
  inactive.db.raw().prepare("UPDATE agent_instances SET status = 'idle' WHERE id = ?").run(inactive.agent.id)
  inactive.s.invalidateCaches(inactive.wsId)
  await inactive.service.observeContextResetAsync({
    workspaceId: inactive.wsId, agentId: inactive.agent.id, sessionId: 'sess-codex',
    source: 'native_boundary', action: 'compact', sourcePath: inactive.rolloutPath
  })
  assert.equal(await readLeadWakeSlot(inactive.db.getAdapter(), {
    workspaceId: inactive.wsId, agentId: inactive.agent.id, sessionId: 'sess-codex'
  }), undefined)

  // 4. Wrong session -> refused, no wake.
  const wrongSession = await createCodexLeadFixture(ctx, 'ws-wrong-sess', { enableTimers: false })
  wrongSession.writeCompactRollout(Date.now() - 50)
  const bad = await wrongSession.service.observeContextResetAsync({
    workspaceId: wrongSession.wsId, agentId: wrongSession.agent.id, sessionId: 'sess-other',
    source: 'native_boundary', action: 'compact', sourcePath: wrongSession.rolloutPath
  })
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'identity_or_binding_mismatch')

  // 5. Ordinary worker -> completes compact cycle, queues no lead wake.
  const worker = await createCodexLeadFixture(ctx, 'ws-worker', { leadRoles: ['dev'], makeLead: false, enableTimers: false })
  worker.db.raw().prepare(
    "INSERT INTO tasks (id, list_id, title, status, priority, metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'ready', 1, ?, ?, ?)"
  ).run('t-wk', `work::workspace-${worker.wsId}`, 'Task', JSON.stringify({
    workspaceId: worker.wsId, requiredRoles: ['dev']
  }), new Date(worker.startMs - 5000).toISOString(), new Date(worker.startMs - 5000).toISOString())
  const workerCycle = await worker.createCompactCycle('command_delivered')
  worker.writeCompactRollout(Date.now() - 50)
  const workerObs = await worker.service.observeContextResetAsync({
    workspaceId: worker.wsId, agentId: worker.agent.id, sessionId: 'sess-codex',
    source: 'native_boundary', action: 'compact', sourcePath: worker.rolloutPath
  })
  assert.deepEqual(workerObs.completedCycleIds, [workerCycle.id])
  assert.equal(await readLeadWakeSlot(worker.db.getAdapter(), {
    workspaceId: worker.wsId, agentId: worker.agent.id, sessionId: 'sess-codex'
  }), undefined)

  // 6. Stale reset timestamp (observedAt <= issuedAt) -> no completion, no wake.
  const stale = await createCodexLeadFixture(ctx, 'ws-stale-reset', { enableTimers: false })
  stale.db.raw().prepare(
    "INSERT INTO tasks (id, list_id, title, status, priority, metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'ready', 1, ?, ?, ?)"
  ).run('t-stale', `work::workspace-${stale.wsId}`, 'Task', JSON.stringify({
    workspaceId: stale.wsId, requiredRoles: ['dev']
  }), new Date(stale.startMs - 5000).toISOString(), new Date(stale.startMs - 5000).toISOString())
  await stale.createCompactCycle('command_delivered', -100)
  stale.writeCompactRollout(Date.now() - 5_000)
  const staleObs = await stale.service.observeContextResetAsync({
    workspaceId: stale.wsId, agentId: stale.agent.id, sessionId: 'sess-codex',
    source: 'native_boundary', action: 'compact', sourcePath: stale.rolloutPath
  })
  assert.deepEqual(staleObs.completedCycleIds, [])
  assert.equal(await readLeadWakeSlot(stale.db.getAdapter(), {
    workspaceId: stale.wsId, agentId: stale.agent.id, sessionId: 'sess-codex'
  }), undefined)
})
