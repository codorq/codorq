process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { evaluateAndInjectContextPolicyAsync } from '../src/core/context-policy.js'
import { computeAttention } from '../src/core/attention.js'
import { liveEventBus, type LiveEvent } from '../src/core/event-bus.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { buildOperatorInbox } from '../web/src/cockpit/operator-inbox.js'

async function setup(engine: 'sqlite' | 'postgres' = 'sqlite') {
  const db = await createTestMemoryDb(engine === 'postgres' ? { dbEngine: 'postgres', postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER } } : {})
  const calls: string[][] = []
  const provider = providerProcessFixture([{ id: namespacedPaneId(19), session: 'tns-codorq-reset-reminder', window: 0, index: 19, family: 'claude' }])
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    backgroundTimersDisabled: true,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: args => { calls.push([...args]); return provider.evidence(args) ?? { status: 0, stdout: 'operator typing\n', stderr: '' } }
  } as ConstructorParameters<typeof MemoryService>[1])
  const ws = 'ws-manual-reset-reminders'
  await service.upsertWorkspaceAsync({ id: ws, title: 'Manual reset', paths: ['/tmp/manual-reset'] })
  const agent = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles: ['dev'], sessionId: 'sess-pending-reset' })
  await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: agent.id, sessionId: agent.sessionId!, primaryPaneId: namespacedPaneId(19), tmuxSessionName: 'tns-codorq-reset-reminder', primaryWindowIndex: 0 })
  const binding = await service.createTerminalBinding({ workspaceId: ws, agentId: agent.id, sessionId: agent.sessionId!, tmuxSessionName: 'tns-codorq-reset-reminder', tmuxWindowIndex: 0, tmuxPaneIndex: 19, tmuxPaneId: namespacedPaneId(19) })
  const store = { adapter: db.getAdapter() }
  const cycle = await lifecycle.createCycle(store, { workspaceId: ws, agentId: agent.id, sessionId: agent.sessionId!, bindingId: binding.id, tmuxPaneId: binding.tmuxPaneId, family: 'claude', action: 'clear', mode: 'advisory', threshold: 45, pct: 45.1 })
  await lifecycle.markCycleDelivered(store, cycle.id)
  await lifecycle.transitionCycle(store, cycle.id, ['pending'], 'awaiting_operator', 'awaiting_operator:advisory_mode', { acknowledgedAt: cycle.issuedAt, checkpointAt: cycle.issuedAt })
  let now = Date.parse(cycle.issuedAt)
  const events: LiveEvent[] = []
  const unsubscribe = liveEventBus.subscribe(e => { if (e.type === 'context.reminder' && e.workspaceId === ws) events.push(e) })
  const evaluate = async (pct = 80.69, sampleAt = now) => {
    const fresh = await service.getAgentInstanceByIdAsync(agent.id)
    const b = await service.getTerminalBinding(agent.id, ws)
    const deps = (service as any).contextPolicyDeps(undefined, [...await lifecycle.listOpenCycles(store, ws), ...await lifecycle.listObservedResetFences(store, ws)])
    deps.now = () => now
    return evaluateAndInjectContextPolicyAsync(deps, { workspace: await service.getWorkspaceByIdAsync(ws), agents: [fresh!], bindings: [{ ...b!, contextUsage: { pct, calibrated: true, source: 'status-line', measuredAt: new Date(sampleAt).toISOString() } }] })
  }
  return { db, service, ws, agent, binding, cycle, store, events, calls, evaluate,
    advance: (ms: number) => { now += ms }, now: () => now,
    close: async () => { unsubscribe(); await db.close() } }
}

test('acknowledged 45.1% clear remains the same cycle at 80.69%, reminders survive fresh deps and are bounded', async () => {
  const t = await setup()
  try {
    t.advance(19 * 60_000)
    assert.equal((await t.evaluate()).size, 0, 'manual cycle does not protect/hold ordinary work')
    assert.equal(t.events.length, 0)
    t.advance(60_000)
    await Promise.all([t.evaluate(), t.evaluate()])
    assert.equal(t.events.length, 1, 'concurrent ticks reserve exactly one reminder')
    assert.match(String(t.events[0].payload.message), /80.69%/)
    assert.match(String(t.events[0].payload.title), new RegExp(t.binding.tmuxPaneId!))
    const after = (await lifecycle.getCycle(t.store, t.cycle.id))!
    assert.equal(after.status, 'awaiting_operator')
    assert.equal(after.lastOutcome, 'awaiting_operator:advisory_mode')
    assert.equal(after.checkpointAt, t.cycle.issuedAt)
    assert.equal(after.operatorRemindedAt, new Date(t.now()).toISOString())
    await t.evaluate() // new dependency object/no in-memory timing, equivalent to scheduler restart
    assert.equal(t.events.length, 1)
    t.advance(20 * 60_000)
    await t.evaluate()
    assert.equal(t.events.length, 2)
    assert.equal((await lifecycle.listOpenCycles(t.store, t.ws)).length, 1, 'no new cycle/checkpoint')
    assert.equal(t.calls.filter(c => ['paste-buffer', 'send-keys'].includes(c[0])).length, 0, 'busy/composer untouched')
  } finally { await t.close() }
})

test('fresh hard threshold escalates after acknowledgement immediately and only once inside reminder interval', async () => {
  const t = await setup()
  try {
    t.advance(60_000)
    await t.evaluate(95, t.now() - 10 * 60_000)
    assert.equal(t.events.length, 0, 'stale high usage does not escalate')
    await t.evaluate(95)
    await t.evaluate(95)
    assert.equal(t.events.length, 1)
    assert.equal(t.events[0].payload.hard, true)
    assert.ok((await lifecycle.getCycle(t.store, t.cycle.id))?.hardNotifiedAt)
  } finally { await t.close() }
})

for (const disposition of ['complete', 'retire', 'disabled', 'replacement'] as const) test(`stop reminders on ${disposition}`, async () => {
  const t = await setup()
  try {
    t.advance(20 * 60_000)
    if (disposition === 'disabled') await t.service.updateWorkspaceContextPolicyAsync(t.ws, { mode: 'disabled' })
    else if (disposition === 'replacement') {
      t.db.getAdapter().requireSqlite().prepare("UPDATE terminal_bindings SET status = 'replaced' WHERE id = ?").run(t.binding.id)
    } else await t.service.resolveContextLifecycleCycleAsync({ workspaceId: t.ws, cycleId: t.cycle.id, resolution: disposition, route: 'operator' })
    await t.evaluate(80.69)
    assert.equal(t.events.length, 0)
  } finally { await t.close() }
})

test('operator attention survives ordinary work/heartbeat and reads current usage, name, pane and age', async () => {
  const t = await setup()
  try {
    await t.service.heartbeatRuntimeSessionAsync({ agentId: t.agent.id, sessionId: t.agent.sessionId!, contextUsage: { pct: 80.69, source: 'status-line', measuredAt: new Date().toISOString() } })
    const read = async () => (await computeAttention({ service: t.service }, { workspaceId: t.ws })).signals.filter(s => s.id.endsWith(t.cycle.id))
    const [signal] = await read()
    assert.ok(signal.requiresOperator)
    assert.match(signal.requestedAction!, /Run \/clear/)
    assert.match(signal.requestedAction!, /checkpointed .* ago/)
    assert.match(signal.reason, /Latest usage 80.69%/)
    assert.match(signal.requestedAction!, new RegExp(t.binding.tmuxPaneId!))
    const inbox = buildOperatorInbox({ signals: [signal] })
    assert.equal(inbox.actionRequired.length, 1)
    assert.match(inbox.actionRequired[0].title, /Run \/clear/)
    assert.match(inbox.actionRequired[0].detail, /Latest usage 80.69%/)
    assert.equal(signal.primaryAction?.route, `/admin?workspaceId=${t.ws}`)
    assert.equal((await read()).length, 1, 'attention read/navigation does not consume cycle')
    await t.service.resolveContextLifecycleCycleAsync({ workspaceId: t.ws, cycleId: t.cycle.id, resolution: 'retire', route: 'operator' })
    assert.equal((await read()).length, 0)
  } finally { await t.close() }
})

test('verified native reset receipt stops reminders and removes the durable inbox item', async () => {
  const t = await setup()
  try {
    t.advance(60_000)
    assert.deepEqual(await lifecycle.reconcileObservedReset(t.store, {
      workspaceId: t.ws, agentId: t.agent.id, sessionId: t.agent.sessionId!,
      bindingId: t.binding.id, tmuxPaneId: t.binding.tmuxPaneId!, family: 'claude', action: 'clear',
      observedAt: new Date(t.now()).toISOString(), source: 'native_boundary', nowMs: t.now()
    }), [t.cycle.id])
    t.advance(20 * 60_000)
    await t.evaluate()
    assert.equal(t.events.length, 0)
    const attention = await computeAttention({ service: t.service }, { workspaceId: t.ws })
    assert.ok(!attention.signals.some(s => s.id.endsWith(t.cycle.id)))
  } finally { await t.close() }
})

test('configured cooldown bounds recurring reminders with a one-minute minimum', async () => {
  const t = await setup()
  try {
    await t.service.updateWorkspaceContextPolicyAsync(t.ws, { cooldownMinutes: 0 })
    t.advance(59_999)
    await t.evaluate()
    assert.equal(t.events.length, 0)
    t.advance(1)
    await t.evaluate()
    assert.equal(t.events.length, 1)
    t.advance(59_999)
    await t.evaluate()
    assert.equal(t.events.length, 1)
    t.advance(1)
    await t.evaluate()
    assert.equal(t.events.length, 2)
  } finally { await t.close() }
})

test('postgres: reminder reservation has one concurrent winner and preserves acknowledgement', async () => {
  const t = await setup('postgres')
  try {
    t.advance(20 * 60_000)
    await Promise.all([t.evaluate(), t.evaluate()])
    assert.equal(t.events.length, 1)
    const cycle = (await lifecycle.getCycle(t.store, t.cycle.id))!
    assert.equal(cycle.operatorRemindedAt, new Date(t.now()).toISOString())
    assert.equal(cycle.acknowledgedAt, t.cycle.issuedAt)
    assert.equal(cycle.status, 'awaiting_operator')
    await t.evaluate()
    assert.equal(t.events.length, 1)
  } finally { await t.close() }
})

test('earlier reset fence and stale usage cannot hide a later pending manual reminder', async () => {
  const t = await setup()
  try {
    const previous = await lifecycle.createCycle(t.store, { ...t.cycle, workspaceId: t.ws })
    await lifecycle.transitionCycle(t.store, previous.id, ['pending'], 'completed', 'completed:observed_native_boundary', { completedAt: new Date(t.now() - 1000).toISOString() })
    t.advance(20 * 60_000)
    await t.evaluate(80.69, t.now() - 30 * 60_000)
    assert.equal(t.events.length, 1, 'stale pre-reset sample does not block periodic operator reminder')
    assert.equal(t.events[0].payload.hard, false)
  } finally { await t.close() }
})

test('quiet live pane still reminds the operator; heartbeat age is not dismissal', async () => {
  const t = await setup()
  try {
    t.db.getAdapter().requireSqlite().prepare('UPDATE terminal_bindings SET last_heartbeat_at = ? WHERE id = ?').run(new Date(t.now() - 24 * 60 * 60_000).toISOString(), t.binding.id)
    t.advance(20 * 60_000)
    await t.evaluate()
    assert.equal(t.events.length, 1)
  } finally { await t.close() }
})

test('pending manual reset releases a previous context hold and admits ordinary assigned wake delivery', async () => {
  const t = await setup()
  try {
    const fresh = (await t.service.getAgentInstanceByIdAsync(t.agent.id))!
    const apply = (states: Map<string, unknown>) => (t.service as any).applyContextProtectionHolds([fresh], states)
    apply(new Map([[fresh.id, { active: true, action: 'clear', pct: 80.69, reason: 'checkpoint_pending' }]]))
    const protection = await t.evaluate()
    apply(protection)
    const task = t.service.createTask({ listId: `work::workspace-${t.ws}`, title: 'Ordinary assigned work', status: 'ready', metadata: {
      workspaceId: t.ws, assignedAgentId: fresh.id, requiredRoles: ['dev'], acceptanceCriteria: ['admit wake'], testPlan: ['manual reset stays pending']
    } })
    const result = await (t.service as any).sendWakeToBindingAsync({
      workspaceId: t.ws, agent: fresh, binding: t.binding,
      target: 'tns-codorq-reset-reminder:0.19', taskId: task.id, title: task.title, reason: 'assigned_claim',
      skipTerminalInjection: true // Exercise admission/coalescing; busy-composer safety is tested separately.
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal((await lifecycle.getCycle(t.store, t.cycle.id))?.status, 'awaiting_operator')
  } finally { await t.close() }
})
