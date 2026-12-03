process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { buildUsageBaseline } from '../src/core/context-usage-relief.js'
import { deriveContextLifecycleChecks, evaluateAndInjectContextPolicyAsync, type ContextPolicyDeps } from '../src/core/context-policy.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

// Real private store and real, distinct service contexts. Native delivery is an explicit
// double: these regressions assert issuance/state/preflight, never claim an actual reset.
async function fixture(ctx: TestContext) {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_900_000_000_000 })
  const root = mkdtempSync(join(tmpdir(), 'codorq-cycle-evidence-'))
  const config = buildTestMemoryConfig({ dbEngine: 'sqlite', dbPath: ':memory:', dataDir: root,
    memoryDir: join(root, 'memory'), longTermMemoryPath: join(root, 'MEMORY.md'),
    events: { enabled: false, dir: join(root, 'events') }, snapshots: { dir: join(root, 'snapshots') } })
  const db = await createTestMemoryDb(config)
  const service = new MemoryService(db, { ...config, schedulerDisabled: true, backgroundTimersDisabled: true,
    processLister: () => [], processStartTimeReader: () => null, hostMachineIdReader: () => 'private-cycle-evidence',
    tmuxRunner: args => {
      if (['send-keys', 'paste-buffer', 'set-buffer'].includes(args[0])) throw new Error('native writes forbidden in evidence recovery fixture')
      return { status: 1, stdout: '', stderr: 'fixture has no native tmux server' }
    } })
  ctx.after(async () => { try { await service.close() } finally { await db.close(); rmSync(root, { recursive: true, force: true }) } })
  const workspace = await service.upsertWorkspaceAsync({ id: 'cycle-evidence', title: 'Private cycle evidence', paths: [root],
    metadata: { contextPolicy: { mode: 'automatic', cooldownMinutes: 20 } } })
  const agent = await service.registerAgentInstance({ workspaceId: workspace.id, family: 'claude', roles: ['dev'],
    model: 'claude-opus-5-5', sessionId: 'private-cycle-session' })
  const binding = await service.createTerminalBinding({ workspaceId: workspace.id, agentId: agent.id,
    sessionId: agent.sessionId, tmuxPaneId: '%990402', tmuxSessionName: 'tns-cycle-evidence', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  const usage = { pct: 75, usedTokens: 750_000, windowTokens: 1_000_000, source: 'claude-transcript' as const,
    sourceEventAt: new Date().toISOString(), measuredAt: new Date().toISOString(), calibrated: true }
  binding.contextUsage = usage
  const store = { adapter: db.getAdapter() }
  const issue = (baseline = true, mode: 'automatic' | 'advisory' = 'automatic') => lifecycle.createCycle(store, {
    workspaceId: workspace.id, agentId: agent.id, sessionId: agent.sessionId!, bindingId: binding.id,
    tmuxPaneId: binding.tmuxPaneId, family: 'claude', action: 'compact', mode, threshold: 50, pct: 75,
    baselineUsage: baseline ? buildUsageBaseline(usage, agent.model) : null })
  const readCycles = async () => [...await lifecycle.listOpenCycles(store, workspace.id),
    ...await lifecycle.listDirectiveDispositions(store, workspace.id)]
  const scoped = service.withMcpSession('private-resolver').withVerifiedOperator()
  ;(scoped as any).recordSchedulerWakeAsync = async () => {}
  const resolve = (id: string, resolution: 'retry' | 'retire' | 'complete') => scoped.resolveContextLifecycleCycleAsync({
    workspaceId: workspace.id, cycleId: id, resolution, route: 'operator' })
  return { db, service, scoped, workspace, agent, binding, usage, store, issue, readCycles, resolve }
}

for (const missing of ['model', 'baseline', 'checkpoint'] as const) {
  test(`automatic READY missing ${missing} becomes one actionable recovery item without fabricating evidence`, async ctx => {
    const f = await fixture(ctx)
    if (missing === 'model') f.agent.model = undefined
    const issued = await f.issue(missing !== 'baseline')
    // Evidence that is still missing keeps the cycle parked; once present, the runtime retries it (task e8cfee56).
    if (missing === 'baseline') f.binding.contextUsage = { ...f.usage, calibrated: false }
    const checkpointAt = new Date().toISOString()
    await lifecycle.transitionCycle(f.store, issued.id, ['pending'], 'ready', 'acknowledged',
      missing === 'checkpoint' ? {} : { acknowledgedAt: checkpointAt, checkpointAt })
    const s = f.service as any
    let authorizations = 0
    s.authorizeContextResetAsync = async () => { authorizations++; throw new Error('missing evidence must not reach native preflight') }
    for (let i = 0; i < 2; i++) {
      await s.executeContextLifecycleCyclesAsync(f.workspace, [f.binding], [f.agent], await f.readCycles())
    }
    const after = (await lifecycle.getCycle(f.store, issued.id))!
    assert.equal(after.status, 'awaiting_operator')
    assert.equal(after.lastOutcome, `awaiting_operator:recovery_${missing}_missing`)
    assert.equal(after.checkpointAt, missing === 'checkpoint' ? undefined : checkpointAt)
    assert.deepEqual(after.baselineUsage, issued.baselineUsage)
    assert.equal(after.completedAt, undefined)
    assert.equal(authorizations, 0)
    const checks = deriveContextLifecycleChecks({ cycles: await f.readCycles(), agents: [f.agent],
      bindings: [f.binding], nowMs: Date.now() })
    assert.equal(checks.length, 1)
    assert.match(checks[0].title, /Repair context evidence/)
    assert.match(checks[0].detail, /retry this exact cycle/)
    assert.doesNotMatch(checks[0].title, /Run \/compact/)
    assert.equal(f.agent.model, missing === 'model' ? undefined : 'claude-opus-5-5')
  })
}

test('a calibrated observed model supplies a baseline but does not bypass freshness or native input guards', async ctx => {
  const f = await fixture(ctx)
  assert.equal(buildUsageBaseline(f.usage, undefined), null)
  assert.equal(buildUsageBaseline({ ...f.usage, usedTokens: undefined }, f.agent.model), null)
  const issued = await f.issue()
  assert.ok(issued.baselineUsage)
  await lifecycle.transitionCycle(f.store, issued.id, ['pending'], 'ready', 'acknowledged', { checkpointAt: new Date().toISOString() })
  const s = f.service as any
  for (const reason of ['agent_paused', 'usage_stale', 'user_input_present', 'process_unverified']) {
    s.authorizeContextResetAsync = async () => ({ ok: false, reason })
    await s.executeContextLifecycleCyclesAsync(f.workspace, [f.binding], [f.agent], await f.readCycles())
    const after = (await lifecycle.getCycle(f.store, issued.id))!
    assert.equal(after.status, 'ready')
    assert.equal(after.lastOutcome, `deferred:${reason}`)
    assert.equal(after.completedAt, undefined)
  }
})

test('recovery reminders use the existing atomic dedupe and ask for evidence rather than native reset', async ctx => {
  const f = await fixture(ctx)
  const issued = await f.issue(false)
  await lifecycle.transitionCycle(f.store, issued.id, ['pending'], 'awaiting_operator', 'awaiting_operator:recovery_baseline_missing')
  const notices: string[] = []
  const s = f.service as any
  s.ensureControlTopicAsync = async () => {}
  s.addMessageAsync = async (input: { content: string }) => { notices.push(input.content) }
  s.publishLiveEvent = () => {}
  const deps: ContextPolicyDeps = s.contextPolicyDeps(undefined, await f.readCycles())
  for (let i = 0; i < 2; i++) await deps.lifecycle!.remindOperatorAsync!({ cycle: issued, agent: f.agent,
    binding: f.binding, nowMs: Date.now(), intervalMs: 60_000, hard: true })
  assert.equal(notices.length, 1)
  assert.match(notices[0], /no comparable issuing usage sample/)
  assert.match(notices[0], /retry this exact cycle/)
  assert.doesNotMatch(notices[0], /Run the action at a safe boundary/)
  assert.equal((await lifecycle.getCycle(f.store, issued.id))!.completedAt, undefined)
})

for (const mode of ['disabled', 'advisory', 'issued-advisory', 'foreign-session'] as const) {
  test(`missing evidence preserves ${mode} authority precedence`, async ctx => {
    const f = await fixture(ctx)
    const issued = await f.issue(false, mode === 'issued-advisory' ? 'advisory' : 'automatic')
    await lifecycle.transitionCycle(f.store, issued.id, ['pending'], 'ready', 'acknowledged', { checkpointAt: new Date().toISOString() })
    const workspace = mode === 'disabled' || mode === 'advisory'
      ? { ...f.workspace, metadata: { contextPolicy: { mode } } } : f.workspace
    if (mode === 'foreign-session') f.agent.sessionId = 'replacement-session'
    await (f.service as any).executeContextLifecycleCyclesAsync(workspace, [f.binding], [f.agent], await f.readCycles())
    const after = (await lifecycle.getCycle(f.store, issued.id))!
    assert.equal(after.lastOutcome, mode === 'disabled' ? 'superseded:family_disabled'
      : mode === 'foreign-session' ? 'superseded:identity_or_binding_changed'
        : mode === 'advisory' ? 'awaiting_operator:advisory_mode' : 'awaiting_operator:issued_manual_mode')
    assert.equal(after.completedAt, undefined)
  })
}

for (const resolution of ['retry', 'retire', 'complete'] as const) {
  test(`separate real service ${resolution} disposition reconciles the scheduler cooldown`, async ctx => {
    const f = await fixture(ctx)
    const s = f.service as any
    const sent: string[] = []
    const run = async (service = s) => {
      const deps: ContextPolicyDeps = service.contextPolicyDeps(undefined, await f.readCycles())
      deps.injectCompactDirectiveAsync = async input => { sent.push(input.cycleId!); return { ok: true } }
      deps.recordCompactDirectiveEventAsync = async () => {}
      return evaluateAndInjectContextPolicyAsync(deps, { workspace: f.workspace, agents: [f.agent], bindings: [f.binding] })
    }
    await run()
    assert.equal(sent.length, 1)
    const first = (await lifecycle.getCycle(f.store, sent[0]))!
    assert.ok(first.baselineUsage)
    assert.equal(s.lastContextDirectiveTimes.size, 1)
    assert.notEqual(f.scoped, f.service)
    assert.equal((f.scoped as any).lastContextDirectiveTimes.size, 0, 'the resolver starts with a different local cooldown map')
    ctx.mock.timers.tick(1_000)
    if (resolution === 'complete') await lifecycle.transitionCycle(f.store, first.id, ['pending'], 'ready', 'acknowledged', { checkpointAt: new Date().toISOString() })
    await f.resolve(first.id, resolution)
    assert.equal(s.lastContextDirectiveTimes.size, 1, 'resolver cannot mutate the scheduler instance map')
    await run()
    assert.equal(sent.length, resolution === 'retry' ? 2 : 1)
    const freshService = f.service.withMcpSession('fresh-policy-context') as any
    await run(freshService)
    assert.equal(sent.length, resolution === 'retry' ? 2 : 1, 'restart retains the delivered cycle or explicit disposition floor')
    if (resolution === 'retry') {
      const replacement = (await lifecycle.getCycle(f.store, sent[1]))!
      assert.notEqual(replacement.id, first.id)
      assert.equal(replacement.sessionId, first.sessionId)
      assert.equal(replacement.bindingId, first.bindingId)
      assert.equal(replacement.status, 'pending')
      assert.equal(replacement.checkpointAt, undefined, 'old checkpoint grants no authority to the replacement')
      assert.equal(replacement.completedAt, undefined)
      await run()
      assert.equal(sent.length, 2, 'retry does not erase the replacement delivery cooldown')
    } else {
      // Expire A's retire/manual-completion floor, then legitimately deliver B. A new
      // request-scoped service must use B's newer durable delivery, not the expired A floor.
      ctx.mock.timers.tick(21 * 60_000)
      Object.assign(f.usage, { pct: 78, usedTokens: 780_000, sourceEventAt: new Date().toISOString(), measuredAt: new Date().toISOString() })
      f.binding.lastHeartbeatAt = new Date().toISOString()
      await run()
      assert.equal(sent.length, 2, 'one replacement is delivered after the old floor expires')
      const replacement = (await lifecycle.getCycle(f.store, sent[1]))!
      assert.notEqual(replacement.id, first.id)
      assert.equal(replacement.status, 'pending')
      assert.equal(replacement.pct, 78)
      assert.ok(replacement.deliveredAt)
      assert.ok(Date.parse(replacement.deliveredAt) > Date.parse((await lifecycle.getCycle(f.store, first.id))!.updatedAt))
      ctx.mock.timers.tick(1_000)
      Object.assign(f.usage, { sourceEventAt: new Date().toISOString(), measuredAt: new Date().toISOString() })
      f.binding.lastHeartbeatAt = new Date().toISOString()
      const restarted = f.service.withMcpSession(`after-${resolution}-replacement`) as any
      assert.equal(restarted.lastContextDirectiveTimes.size, 0)
      await run(restarted)
      assert.equal(sent.length, 2, 'fresh service preserves the newer replacement cooldown')
      assert.deepEqual(await lifecycle.getCycle(f.store, replacement.id), replacement, 'B is neither superseded nor otherwise changed')
      assert.deepEqual((await lifecycle.listOpenCycles(f.store, f.workspace.id)).map(c => c.id), [replacement.id])
    }
  })
}

test('foreign and future dispositions cannot release a current scheduler cooldown; unauthorized retry changes nothing', async ctx => {
  const f = await fixture(ctx)
  const issued = await f.issue()
  await lifecycle.markCycleDelivered(f.store, issued.id)
  const s = f.service as any
  s.lastContextDirectiveTimes.set(f.agent.id, { atMs: Date.now(), pct: 75, escalated: false })
  await assert.rejects(f.service.resolveContextLifecycleCycleAsync({ workspaceId: f.workspace.id, cycleId: issued.id,
    resolution: 'retry', route: 'agent', actorAgentId: 'not-workspace-lead' }), /only the current workspace lead/)
  assert.equal((await lifecycle.getCycle(f.store, issued.id))!.status, 'pending')
  const disposition = { ...issued, status: 'superseded' as const, lastOutcome: 'superseded:retry_by_operator' }
  let attempts = 0
  for (const changed of [{ sessionId: 'foreign' }, { bindingId: 'foreign' }, { tmuxPaneId: '%990403' },
    { family: 'codex' }, { updatedAt: new Date(Date.now() + 1_000).toISOString() }]) {
    const deps: ContextPolicyDeps = s.contextPolicyDeps(undefined, [{ ...disposition, ...changed }])
    deps.injectCompactDirectiveAsync = async () => { attempts++; return { ok: false, reason: 'unexpected_delivery' } }
    await evaluateAndInjectContextPolicyAsync(deps, { workspace: f.workspace, agents: [f.agent], bindings: [f.binding] })
  }
  assert.equal(attempts, 0, 'foreign/future retry cannot bypass cooldown')
})

test('the store retains only the latest disposition per recipient and resolves timestamp ties conservatively', async ctx => {
  const f = await fixture(ctx)
  const retry = await f.issue()
  await lifecycle.transitionCycle(f.store, retry.id, ['pending'], 'superseded', 'superseded:retry_by_operator')
  const retire = await f.issue()
  await lifecycle.transitionCycle(f.store, retire.id, ['pending'], 'superseded', 'superseded:retire_by_operator')
  assert.deepEqual((await lifecycle.listDirectiveDispositions(f.store, f.workspace.id)).map(c => c.id), [retire.id])
  ctx.mock.timers.tick(1_000)
  const newer = await f.issue()
  await lifecycle.transitionCycle(f.store, newer.id, ['pending'], 'superseded', 'superseded:retry_by_operator')
  assert.deepEqual((await lifecycle.listDirectiveDispositions(f.store, f.workspace.id)).map(c => c.id), [newer.id])
})

// Task e8cfee56: evidence that arrives after issuance retries the cycle the way a lead retry does.
for (const state of ['parked', 'would-park'] as const) {
  test(`a ${state} cycle is retried by the runtime once the model and a calibrated sample are recorded`, async ctx => {
    const f = await fixture(ctx)
    f.agent.model = undefined
    const issued = await f.issue()
    assert.ok(!issued.baselineUsage)
    const checkpointAt = new Date().toISOString()
    await lifecycle.transitionCycle(f.store, issued.id, ['pending'], 'ready', 'acknowledged', { acknowledgedAt: checkpointAt, checkpointAt })
    const s = f.service as any
    s.authorizeContextResetAsync = async () => { throw new Error('a recovered cycle is replaced, never executed') }
    if (state === 'parked') {
      await s.executeContextLifecycleCyclesAsync(f.workspace, [f.binding], [f.agent], await f.readCycles())
      assert.equal((await lifecycle.getCycle(f.store, issued.id))!.lastOutcome, 'awaiting_operator:recovery_model_missing')
    }
    s.lastContextDirectiveTimes.set(f.agent.id, { atMs: Date.now(), pct: 75, escalated: false })
    f.agent.model = 'claude-opus-5-5'
    ctx.mock.timers.tick(60_000)
    await s.executeContextLifecycleCyclesAsync(f.workspace, [f.binding], [f.agent], await f.readCycles())
    const retried = (await lifecycle.getCycle(f.store, issued.id))!
    assert.equal(retried.status, 'superseded')
    assert.equal(retried.lastOutcome, 'superseded:retry_by_runtime_evidence_recovered')
    assert.equal(retried.completedAt, undefined)
    assert.equal(s.lastContextDirectiveTimes.has(f.agent.id), false)

    Object.assign(f.usage, { sourceEventAt: new Date().toISOString(), measuredAt: new Date().toISOString() })
    f.binding.lastHeartbeatAt = new Date().toISOString()
    const sent: string[] = []
    const deps: ContextPolicyDeps = s.contextPolicyDeps(undefined, await f.readCycles())
    deps.injectCompactDirectiveAsync = async input => { sent.push(input.cycleId!); return { ok: true } }
    deps.recordCompactDirectiveEventAsync = async () => {}
    await evaluateAndInjectContextPolicyAsync(deps, { workspace: f.workspace, agents: [f.agent], bindings: [f.binding] })
    assert.equal(sent.length, 1, 'a fresh cycle is issued at once')
    const fresh = (await lifecycle.getCycle(f.store, sent[0]))!
    assert.notEqual(fresh.id, issued.id)
    assert.ok(fresh.baselineUsage)
    assert.equal(fresh.checkpointAt, undefined, 'the replacement needs its own checkpoint')
  })
}

test('a parked cycle whose model never appears stays parked and issues nothing', async ctx => {
  const f = await fixture(ctx)
  f.agent.model = undefined
  const issued = await f.issue()
  const checkpointAt = new Date().toISOString()
  await lifecycle.transitionCycle(f.store, issued.id, ['pending'], 'ready', 'acknowledged', { acknowledgedAt: checkpointAt, checkpointAt })
  const s = f.service as any
  for (let i = 0; i < 3; i++) {
    ctx.mock.timers.tick(60_000)
    await s.executeContextLifecycleCyclesAsync(f.workspace, [f.binding], [f.agent], await f.readCycles())
  }
  const after = (await lifecycle.getCycle(f.store, issued.id))!
  assert.equal(after.status, 'awaiting_operator')
  assert.equal(after.lastOutcome, 'awaiting_operator:recovery_model_missing')
  assert.deepEqual((await lifecycle.listOpenCycles(f.store, f.workspace.id)).map(c => c.id), [issued.id])
})

for (const registeredModel of ['unrecognised-model-name', 'claude-haiku-4-5']) {
  test(`an unrecognized or window-incompatible model (${registeredModel}) keeps a parked cycle parked even with a calibrated sample`, async ctx => {
    const f = await fixture(ctx)
    f.agent.model = undefined
    const issued = await f.issue()
    const checkpointAt = new Date().toISOString()
    await lifecycle.transitionCycle(f.store, issued.id, ['pending'], 'ready', 'acknowledged', { acknowledgedAt: checkpointAt, checkpointAt })
    const s = f.service as any
    await s.executeContextLifecycleCyclesAsync(f.workspace, [f.binding], [f.agent], await f.readCycles())
    assert.equal((await lifecycle.getCycle(f.store, issued.id))!.lastOutcome, 'awaiting_operator:recovery_model_missing')

    // Binding still carries the prior calibrated 1M sample; an unrecognized model or a 200k model
    // cannot retire the parked cycle.
    f.agent.model = registeredModel
    ctx.mock.timers.tick(60_000)
    await s.executeContextLifecycleCyclesAsync(f.workspace, [f.binding], [f.agent], await f.readCycles())
    const after = (await lifecycle.getCycle(f.store, issued.id))!
    assert.equal(after.status, 'awaiting_operator', `${registeredModel} must not supersede parked cycle`)
    assert.equal(after.lastOutcome, 'awaiting_operator:recovery_model_missing')
  })
}

test('a checkpointed cycle deferred past ten minutes with the same reason surfaces one item and resets on reason change', async ctx => {
  const f = await fixture(ctx)
  const issued = await f.issue()
  const checkpointAt = new Date().toISOString()
  await lifecycle.transitionCycle(f.store, issued.id, ['pending'], 'ready', 'acknowledged', { acknowledgedAt: checkpointAt, checkpointAt })
  const s = f.service as any
  let deferralReason = 'busy_pane'
  s.authorizeContextResetAsync = async () => ({ ok: false, reason: deferralReason })
  const checks = async () => deriveContextLifecycleChecks({ cycles: await f.readCycles(), agents: [f.agent], bindings: [f.binding], nowMs: Date.now() })

  // First deferral lands at checkpoint + 9m; 2m later (checkpoint + 11m) it is only 2m deferred.
  ctx.mock.timers.tick(9 * 60_000)
  await s.executeContextLifecycleCyclesAsync(f.workspace, [f.binding], [f.agent], await f.readCycles())
  assert.equal((await lifecycle.getCycle(f.store, issued.id))!.lastOutcome, 'deferred:busy_pane')
  ctx.mock.timers.tick(2 * 60_000)
  assert.deepEqual(await checks(), [], '11m after checkpoint is only 2m into the deferral')

  // Changing the reason resets the 10-minute deferral clock.
  deferralReason = 'usage_not_fresh_for_session'
  await s.executeContextLifecycleCyclesAsync(f.workspace, [f.binding], [f.agent], await f.readCycles())
  assert.equal((await lifecycle.getCycle(f.store, issued.id))!.lastOutcome, 'deferred:usage_not_fresh_for_session')
  ctx.mock.timers.tick(9 * 60_000)
  await s.executeContextLifecycleCyclesAsync(f.workspace, [f.binding], [f.agent], await f.readCycles())
  assert.deepEqual(await checks(), [], 'identical repeat at 9m does not fire early')

  ctx.mock.timers.tick(2 * 60_000)
  await s.executeContextLifecycleCyclesAsync(f.workspace, [f.binding], [f.agent], await f.readCycles())
  const items = await checks()
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'context_lifecycle_awaiting_operator')
  assert.match(items[0].title, /%990402/)
  assert.match(items[0].title, /usage_not_fresh_for_session/)
  assert.match(items[0].title, /deferred 11m: usage_not_fresh_for_session/)
  await lifecycle.transitionCycle(f.store, issued.id, ['ready'], 'superseded', 'superseded:identity_or_binding_changed')
  assert.deepEqual(await checks(), [])
})
