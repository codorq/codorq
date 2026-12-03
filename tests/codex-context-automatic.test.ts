process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { buildUsageBaseline } from '../src/core/context-usage-relief.js'
import { evaluateContextPolicyDecision, resolveContextPolicy, resolveLifecycleCommand, resolveFamilyCompactCommand } from '../src/core/context-policy.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const WS = 'codex-automatic-private'
const policy = { mode: 'automatic', softPct: 75, leadSoftPct: 75, boundaryClearPct: 50, hardPct: 90 }
type DriverInput = {
  prompt: string; allowBusyPaneDelivery: boolean; allowUserInputOverride: boolean
  deliveryFence: () => Promise<boolean>; onLifecycleCommandWrite: () => void
}

// Test-only view of the existing private methods; production visibility stays private.
type FixtureService = {
  getWorkspaceById(workspaceId: string): unknown
  listAgentInstancesAsync(workspaceId: string): Promise<unknown[]>
  executeContextLifecycleCyclesAsync(workspace: unknown, bindings: unknown[], agents: unknown[], cycles: lifecycle.ContextLifecycleCycle[]): Promise<void>
  sendWakeToBindingAsync(input: DriverInput): Promise<{ ok: boolean; reason?: string }>
}

async function fixture(ctx: TestContext, acknowledge = true, issuedMode: 'automatic' | 'advisory' = 'automatic') {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_900_000_000_000 })
  const root = mkdtempSync(join(tmpdir(), 'codorq-398-codex-compact-'))
  let db: Awaited<ReturnType<typeof createTestMemoryDb>> | undefined
  let service: MemoryService | undefined
  ctx.after(async () => {
    try { await service?.close() } finally {
      try { await db?.close() } finally { rmSync(root, { recursive: true, force: true }) }
    }
  })
  const config = buildTestMemoryConfig({ dataDir: root, memoryDir: join(root, 'memory'), longTermMemoryPath: join(root, 'MEMORY.md'),
    events: { enabled: false, dir: join(root, 'events') }, snapshots: { dir: join(root, 'snapshots') } })
  db = await createTestMemoryDb(config)
  const provider = providerProcessFixture([{ id: '%990398', session: 'tns-codex-compact-private', family: 'codex', index: 1 }])
  const rolloutPath = join(root, 'rollout-native-compact.jsonl')
  service = new MemoryService(db, { ...config, dataDir: root, schedulerDisabled: true, backgroundTimersDisabled: true,
    hostMachineIdReader: () => 'codex-private-synthetic-host', processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    contextResetCodexSessionsRoot: root,
    contextResetOpenFiles: pid => {
      assert.equal(pid, process.pid)
      if (!existsSync(rolloutPath)) return []
      const stat = statSync(rolloutPath)
      return [{ path: rolloutPath, device: stat.dev, inode: stat.ino }]
    },
    tmuxRunner: args => provider.evidence(args) ?? { status: 0, stdout: args.includes('#{pane_current_command}') ? 'codex\n' : '', stderr: '' } })
  service.upsertWorkspace({ id: WS, title: WS, paths: [root], metadata: { contextPolicy: { ...policy, mode: issuedMode } } })
  service.upsertTaskList({ id: `work::workspace-${WS}`, title: 'Private context fixture tasks' })
  const sessionId = randomUUID()
  const agent = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], model: 'gpt-6.1-sol', sessionId })
  await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: agent.id, sessionId,
    tmuxSessionName: 'tns-codex-compact-private', primaryWindowIndex: 0, primaryPaneId: '%990398' })
  const binding = await service.createTerminalBinding({ workspaceId: WS, agentId: agent.id, sessionId,
    tmuxSessionName: 'tns-codex-compact-private', tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: '%990398' })
  const usage = { usedTokens: 160_000, windowTokens: 200_000, pct: 80, source: 'codex-rollout' as const,
    calibrated: true, sourceEventAt: new Date().toISOString(), measuredAt: new Date().toISOString() }
  await service.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId, contextUsage: usage })
  const store = { adapter: db.getAdapter() }
  const issued = await lifecycle.createCycle(store, { workspaceId: WS, agentId: agent.id, sessionId,
    bindingId: binding.id, tmuxPaneId: '%990398', family: 'codex', action: 'compact', mode: issuedMode, threshold: 75, pct: 80,
    baselineUsage: buildUsageBaseline(usage, agent.model) })
  if (acknowledge) {
    await service.captureCheckpoint({ workspaceId: WS, actorAgentId: agent.id, trigger: 'pre_compact',
      activeTaskId: 'private-task', status: 'in_progress', nextSteps: ['continue from the durable task'] })
    assert.equal((await service.acknowledgeContextLifecycleCycleAsync({ workspaceId: WS, cycleId: issued.id,
      agentId: agent.id, runtimeSessionId: sessionId, action: 'compact' })).ok, true)
    // Command authority needs a comparable event after the acknowledged checkpoint.
    ctx.mock.timers.tick(1)
    Object.assign(usage, { sourceEventAt: new Date().toISOString(), measuredAt: new Date().toISOString() })
    await service.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId, contextUsage: usage })
  }
  const s = service as unknown as FixtureService
  const calls: DriverInput[] = []
  let writes = 0
  let refusal: string | undefined
  let uncertain = false
  let beforeFence: (() => void | Promise<void>) | undefined
  s.sendWakeToBindingAsync = async (input: DriverInput) => {
    calls.push(input)
    assert.equal(input.prompt, '/compact')
    assert.equal(input.allowBusyPaneDelivery, false)
    assert.equal(input.allowUserInputOverride, false)
    await beforeFence?.()
    if (!await input.deliveryFence()) return { ok: false, reason: 'claim_changed' }
    if (refusal) return { ok: false, reason: refusal }
    input.onLifecycleCommandWrite()
    writes += 1
    return uncertain ? { ok: false, reason: 'prompt_consumed_without_submitted_turn' } : { ok: true }
  }
  const current = async () => (await lifecycle.getCycle(store, issued.id))!
  const run = async () => {
    await s.executeContextLifecycleCyclesAsync(s.getWorkspaceById(WS),
      await service!.listTerminalBindings(WS), await s.listAgentInstancesAsync(WS), [await current()])
    // Preserve the real executor and its final write fence.
  }
  return { root, rolloutPath, db, service, agent, binding, sessionId, issued, store, usage, current, run, calls,
    writeCount: () => writes,
    refuse: (reason?: string) => { refusal = reason }, uncertainty: () => { uncertain = true },
    changeBeforeFence: (callback: () => void | Promise<void>) => { beforeFence = callback } }
}

test('Codex lifecycle compact is supported, clear and uncheckpointed hard-wall recovery are not', () => {
  assert.equal(resolveLifecycleCommand('codex', 'compact'), '/compact')
  assert.equal(resolveLifecycleCommand('codex', 'clear'), null)
  assert.equal(resolveFamilyCompactCommand('codex'), null)
})

test('automatic75 and idle50 select compact; advisory boundary remains manual clear', () => {
  const base = { family: 'codex', isLead: false, policy: resolveContextPolicy({ contextPolicy: policy }), nowMs: Date.now() }
  assert.equal(evaluateContextPolicyDecision({ ...base, pct: 74 }).action, 'none')
  assert.equal(evaluateContextPolicyDecision({ ...base, pct: 75 }).action, 'soft')
  const boundary = { atBoundary: true, reason: 'persisted_handoff' }
  const idle = evaluateContextPolicyDecision({ ...base, pct: 50, boundary })
  assert.deepEqual([idle.action, idle.threshold, idle.reason], ['soft', 50, 'boundary_compact_threshold'])
  assert.equal(evaluateContextPolicyDecision({ ...base, pct: 49, boundary }).action, 'none')
  assert.equal(evaluateContextPolicyDecision({ ...base, pct: 50, boundary, policy: { ...base.policy, mode: 'advisory' } }).action, 'clear')
})

test('no compact before a written checkpoint and exact cycle acknowledgement', async ctx => {
  const f = await fixture(ctx, false)
  await f.run()
  assert.equal(f.calls.length, 0)
  assert.equal((await f.current()).status, 'pending')
})

test('one acknowledged Codex cycle has one command owner across simultaneous executors', async ctx => {
  const f = await fixture(ctx)
  assert.equal((await f.current()).mode, 'automatic')
  await Promise.all([f.run(), f.run()])
  assert.equal(f.calls.length, 1)
  assert.equal(f.writeCount(), 1, 'a fresh automatic-issued cycle retains command support')
  assert.equal((await f.current()).status, 'command_delivered')
  await f.run()
  assert.equal(f.calls.length, 1, 'submission cannot be replayed without reset proof')
})

test('an advisory-issued acknowledged ready cycle stays manual after policy becomes automatic', async ctx => {
  const f = await fixture(ctx, true, 'advisory')
  assert.equal((await f.current()).status, 'ready')
  assert.equal((await f.current()).mode, 'advisory')
  assert.ok((await f.current()).acknowledgedAt)
  f.service.upsertWorkspace({ id: WS, title: WS, paths: [f.root], metadata: { contextPolicy: policy } })
  await f.run()
  await f.run()
  assert.equal(f.calls.length, 0)
  assert.equal(f.writeCount(), 0)
  assert.equal((await f.current()).status, 'awaiting_operator')
  assert.equal((await f.current()).lastOutcome, 'awaiting_operator:issued_manual_mode')
})

for (const modeSource of ['supplied', 'stored'] as const) {
  test(`command ownership refuses a manual ${modeSource} cycle even with an automatic counterpart`, async ctx => {
    const f = await fixture(ctx)
    const ready = await f.current()
    if (modeSource === 'stored') f.db.raw().prepare('UPDATE context_lifecycle_cycles SET mode = ? WHERE id = ?').run('advisory', ready.id)
    assert.equal(await lifecycle.claimCycleCommand(f.store, modeSource === 'supplied' ? { ...ready, mode: 'advisory' } : ready), null)
    assert.equal((await f.current()).status, 'ready')
    assert.equal((await f.current()).lastOutcome, ready.lastOutcome)
    assert.equal(f.writeCount(), 0)
  })
}

test('the final stored cycle mode fences a command already claimed under automatic mode', async ctx => {
  const f = await fixture(ctx)
  f.changeBeforeFence(() => {
    f.db.raw().prepare('UPDATE context_lifecycle_cycles SET mode = ? WHERE id = ?').run('advisory', f.issued.id)
  })
  await f.run()
  assert.equal(f.calls.length, 1, 'preflight began before the mode changed')
  assert.equal(f.writeCount(), 0, 'the reread mode prevents any native write')
  assert.equal((await f.current()).lastOutcome, 'deferred:claim_changed')
  await f.run()
  assert.equal(f.calls.length, 1, 'a later tick cannot reuse the prior automatic snapshot')
  assert.equal((await f.current()).status, 'awaiting_operator')
  assert.equal((await f.current()).lastOutcome, 'awaiting_operator:issued_manual_mode')
})

for (const kind of ['checkpoint', 'cycle', 'pane', 'session', 'advisory', 'stale', 'future', 'threshold', 'uncalibrated', 'missing-source', 'pre-checkpoint'] as const) {
  test(`Codex compact refuses changed ${kind} evidence`, async ctx => {
    const f = await fixture(ctx)
    if (kind === 'pre-checkpoint') f.db.raw().prepare('UPDATE terminal_bindings SET context_usage_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...f.usage, sourceEventAt: (await f.current()).baselineUsage!.sourceEventAt }), f.binding.id)
    if (kind === 'checkpoint') f.db.raw().prepare('DELETE FROM agent_checkpoint WHERE agent_id = ?').run(f.agent.id)
    if (kind === 'cycle') f.db.raw().prepare('UPDATE agent_checkpoint SET lifecycle_cycle_id = ? WHERE agent_id = ?').run(randomUUID(), f.agent.id)
    if (kind === 'pane') f.db.raw().prepare('UPDATE terminal_bindings SET tmux_pane_id = ? WHERE id = ?').run('%990399', f.binding.id)
    if (kind === 'session') f.db.raw().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('foreign-session', f.agent.id)
    if (kind === 'advisory' || kind === 'threshold') f.service.upsertWorkspace({ id: WS, title: WS, paths: [f.root],
      metadata: { contextPolicy: kind === 'advisory' ? { ...policy, mode: 'advisory' } : { ...policy, softPct: 85, leadSoftPct: 85 } } })
    if (kind === 'stale' || kind === 'future') f.db.raw().prepare('UPDATE terminal_bindings SET context_usage_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...f.usage, sourceEventAt: new Date(Date.now() + (kind === 'stale' ? -600_000 : 60_000)).toISOString() }), f.binding.id)
    if (kind === 'uncalibrated' || kind === 'missing-source') f.db.raw().prepare('UPDATE terminal_bindings SET context_usage_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...f.usage, calibrated: kind !== 'uncalibrated', sourceEventAt: kind === 'missing-source' ? undefined : f.usage.sourceEventAt }), f.binding.id)
    await f.run()
    assert.equal(f.calls.length, 0, 'no driver invocation with stale authority or usage')
  })
}

test('a policy change during driver preflight fails the final fence before writing', async ctx => {
  const f = await fixture(ctx)
  f.changeBeforeFence(() => {
    f.service.upsertWorkspace({ id: WS, title: WS, paths: [f.root], metadata: { contextPolicy: { ...policy, mode: 'disabled' } } })
  })
  await f.run()
  assert.equal(f.writeCount(), 0)
  assert.equal((await f.current()).status, 'ready')
  assert.equal((await f.current()).lastOutcome, 'deferred:claim_changed')
})

for (const reason of ['target_busy_before_insert', 'operator_input_present', 'target_native_decision_dialog']) {
  test(`a proven prewrite ${reason} refusal leaves the same cycle retryable`, async ctx => {
    const f = await fixture(ctx)
    f.refuse(reason)
    await f.run()
    assert.equal((await f.current()).status, 'ready')
    f.refuse()
    await f.run()
    assert.equal((await f.current()).status, 'command_delivered')
    assert.equal(f.calls.length, 2)
  })
}

test('uncertain slash submission never replays and completes only on explicit same-session native evidence', async ctx => {
  const f = await fixture(ctx)
  f.uncertainty()
  await f.run()
  assert.match((await f.current()).lastOutcome!, /^command_submission_uncertain:/)
  await f.run()
  assert.equal(f.calls.length, 1)
  ctx.mock.timers.tick(1)
  const path = f.rolloutPath
  const compacted = { type: 'compacted', timestamp: new Date().toISOString(), payload: {} }
  writeFileSync(path, [JSON.stringify({ type: 'session_meta', payload: { id: 'foreign-session' } }), JSON.stringify(compacted)].join('\n'))
  assert.equal((await f.service.observeContextResetAsync({ workspaceId: WS, agentId: f.agent.id, sessionId: f.sessionId,
    source: 'native_boundary', action: 'compact', sourcePath: path })).ok, false)
  assert.equal((await f.current()).status, 'command_delivered')
  writeFileSync(path, [JSON.stringify({ type: 'session_meta', payload: { id: f.sessionId } }), JSON.stringify(compacted)].join('\n'))
  assert.equal((await f.service.observeContextResetAsync({ workspaceId: WS, agentId: f.agent.id, sessionId: f.sessionId,
    source: 'native_boundary', action: 'compact', sourcePath: path })).ok, true)
  assert.equal((await f.current()).status, 'completed')
})
