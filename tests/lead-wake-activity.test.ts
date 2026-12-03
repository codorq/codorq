process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { reserveLeadWake, beginLeadWakeDelivery, finishLeadWake, readLeadWakeSlot, supersedeLeadWakeForActivity, acknowledgeLeadWake } from '../src/core/lead-wake-cadence.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import type { StorageAdapter } from '../src/db/adapter.js'

const START = 1_800_000_000_000

async function fixture(ctx: TestContext, deferLeadEvents = false) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-lead-wake-activity-'))
  const config = buildTestMemoryConfig({ dataDir: root, memoryDir: join(root, 'memory'),
    longTermMemoryPath: join(root, 'MEMORY.md') })
  let db: Awaited<ReturnType<typeof createTestMemoryDb>> | undefined
  let service: MemoryService | undefined
  ctx.after(async () => {
    try { await service?.close() } finally {
      try { await db?.close() } finally { rmSync(root, { recursive: true, force: true }) }
    }
  })
  db = await createTestMemoryDb(config)
  const provider = providerProcessFixture([
    { id: '%920011', session: 'tns-activity-lead', family: 'claude', index: 1 },
    { id: '%920012', session: 'tns-activity-dev', family: 'codex', index: 2 }
  ])
  const calls: string[][] = []
  const pane = { mode: 'idle' as 'idle' | 'busy' | 'draft' | 'partial' | 'modal' }
  const capture = createPaneCaptureStub({ claudeTargets: target => provider.familyOf(target) === 'claude' })
  service = new MemoryService(db, { ...config, dataDir: root,
    hostMachineIdReader: () => 'private-activity-fixture',
    // Addressed-queue cases invoke their exact retry seam; defer unrelated task
    // event timers until fixture.close so they cannot race the observed delivery.
    wakeLeadDebounceMs: deferLeadEvents ? 3_600_000 : 0, wakeAckTimeoutMs: 1, wakeLeadFloorMs: 120_000,
    wakeLeadCooldownMs: 120_000, workConservationGraceMs: 3_600_000,
    processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: args => {
      calls.push([...args])
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'claude\n', stderr: '' }
      }
      if (args[0] === 'capture-pane' && pane.mode !== 'idle') {
        const output = { busy: '✳ Thinking…\n❯ \n', draft: '❯ operator draft\n',
          partial: '❯ codorq-wake: che\n', modal: 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n' }
        return { status: 0, stdout: output[pane.mode], stderr: '' }
      }
      return capture(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  const ws = 'private-activity'
  service.upsertWorkspace({ id: ws, title: ws, paths: [root] })
  const lead = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles: ['lead'], sessionId: 'activity-lead' })
  await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: lead.id, sessionId: 'activity-lead',
    tmuxSessionName: 'tns-activity-lead', primaryWindowIndex: 0, primaryPaneId: '%920011' })
  await service.setWorkspaceLeadAsync({ workspaceId: ws, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  const binding = await service.createTerminalBinding({ workspaceId: ws, agentId: lead.id, sessionId: 'activity-lead',
    tmuxSessionName: 'tns-activity-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  const dev = await service.registerAgentInstance({ workspaceId: ws, family: 'codex', roles: ['dev'], sessionId: 'activity-dev' })
  await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: dev.id, sessionId: 'activity-dev',
    tmuxSessionName: 'tns-activity-dev', primaryWindowIndex: 0, primaryPaneId: '%920012' })
  const scope = { workspaceId: ws, agentId: lead.id, sessionId: 'activity-lead' }
  const input = { ...scope, now: START, cooldownMs: 120_000, attentionOnly: false,
    fingerprint: 'old', taskId: 'old-task', reason: 'lead_event' }
  const seed = async () => {
    const reservation = await reserveLeadWake(db!.getAdapter(), input)
    assert.ok('token' in reservation)
    assert.equal(await beginLeadWakeDelivery(db!.getAdapter(), scope, { ...reservation, now: START, fingerprint: 'old' }), true)
    return reservation
  }
  const reconcile = async () => {
    const workspace = await service!.getWorkspaceByIdAsync(ws)
    assert.ok(workspace)
    return (service as any).reconcileLeadWakeActivityAsync(workspace, lead)
  }
  const send = () => (service as any).sendWakeToBindingAsync({ workspaceId: ws, agent: lead, binding,
    target: 'tns-activity-lead:0.1', taskId: 'workspace-event', title: 'New addressed attention',
    reason: 'lead_event', leadAttention: true, contentDedupedByCaller: true, routineLeadFingerprint: 'new-message' })
  return { db, service, scope, input, lead, dev, binding, calls, pane, seed, reconcile, send }
}

// 191b1a69 SOURCE regressions: the worker retains its claim while the lead
// must act on a direct handoff. Exercise real cadence and addressed retry paths.
async function heldHandoff(f: Awaited<ReturnType<typeof fixture>>) {
  const task = await f.service.createTaskAsync({
    listId: `work::workspace-${f.scope.workspaceId}`, title: 'Held worker handoff', status: 'ready',
    metadata: { workspaceId: f.scope.workspaceId, assignedAgentId: f.dev.id,
      requiredRoles: ['dev'], acceptanceCriteria: ['Retain owner'], testPlan: ['Source fixture'] }
  })
  await f.service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: f.dev.id })
  const topic = `workspace/${f.scope.workspaceId}/agent/${f.lead.id}`
  await f.service.upsertSessionAsync({ id: topic, agent: 'system', metadata: { workspaceId: f.scope.workspaceId } })
  await f.service.addMessageAsync({ sessionId: topic, role: 'user', content: 'Lead: commit the frozen worker handoff',
    metadata: { taskId: task.id, type: 'instruction' } })
  f.calls.length = 0
  const post = () => f.service.handleChannelAttentionWakeAsync({ topic,
    message: 'Lead: commit the frozen worker handoff', metadata: { taskId: task.id, type: 'instruction' } })
  const retry = () => (f.service as any).retryPendingAddressedChannelWakesForWorkspaceAsync(f.scope.workspaceId)
  const queue = () => (f.service as any).pendingAddressedChannelWakes.get(`${f.scope.workspaceId}::${f.lead.id}`)
  return { task, post, retry, queue, history: () => f.service.listChannelHistory(topic, 20) }
}

test('held addressed handoff survives old pending generation, heartbeat and foreign work until genuine lead work', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: START })
  const f = await fixture(ctx, true)
  const old = await f.seed()
  const h = await heldHandoff(f)
  const before = h.history()
  ctx.mock.timers.tick(1)
  await h.post()
  assert.ok(h.queue(), 'a cadence refusal retains the addressed follow-up')
  await h.post()
  const queuedAt = h.queue().queuedAtMs
  for (let i = 0; i < 7; i++) {
    ctx.mock.timers.tick(1)
    await f.service.touchLivenessAsync('activity-lead')
    await f.service.touchLivenessAsync('activity-dev', undefined, true)
    await h.retry()
  }
  assert.equal(h.queue().queuedAtMs, queuedAt, 'duplicate posts do not slide TTL')
  assert.equal(h.queue().attempts, 0, 'pending cadence waits do not spend the retry cap')
  assert.equal((await readLeadWakeSlot(f.db.getAdapter(), f.scope))?.token, old.token)
  assert.equal(f.calls.some(c => c[0] === 'paste-buffer' || c[0] === 'send-keys'), false)
  await f.service.touchLivenessAsync('activity-lead', undefined, true)
  ctx.mock.timers.tick(180_000)
  await h.retry()
  assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
  assert.equal(h.queue(), undefined)
  await h.retry()
  assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1, 'new generation is delivered once')
  assert.deepEqual(h.history(), before, 'work and wake delivery never acknowledge the message body')
  const task = await f.service.getTaskByIdAsync(h.task.id)
  assert.equal(task?.status, 'in_progress')
  assert.equal(task?.metadata?.assignedAgentId, f.dev.id)
})

for (const mode of ['busy', 'draft', 'partial', 'modal'] as const) {
  test(`retained lead handoff still waits through ${mode} after genuine work`, async ctx => {
    ctx.mock.timers.enable({ apis: ['Date'], now: START })
    const f = await fixture(ctx, true)
    await f.seed()
    const h = await heldHandoff(f)
    ctx.mock.timers.tick(1)
    await h.post()
    const queuedAt = h.queue().queuedAtMs
    const history = h.history()
    await f.service.touchLivenessAsync('activity-lead', undefined, true)
    ctx.mock.timers.tick(180_000)
    f.pane.mode = mode
    await h.retry()
    if (mode === 'partial') {
      assert.ok(h.queue(), 'the first protected-input refusal retains the addressed generation')
      assert.equal(h.queue().deferredReason, 'target_pending_automated_wake_prompt')
    }
    // The refused delivery leaves lead attention in cooldown, so later retries
    // can report that cadence wait instead of probing the protected input again.
    for (let i = 1; i < 7; i++) await h.retry()
    assert.ok(h.queue(), 'guarded turn/input wait retains the addressed generation')
    assert.equal(h.queue().queuedAtMs, queuedAt, 'protected input does not slide TTL')
    assert.equal(h.queue().attempts, 0, 'protected input does not spend the retry cap')
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer' || c[0] === 'send-keys'), false)
    assert.deepEqual(h.history(), history, 'protected input does not acknowledge the message')
    f.pane.mode = 'idle'
    ctx.mock.timers.tick(180_000)
    await h.retry()
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(h.queue(), undefined)
  })
}

test('retained partial-input handoff expires at the original queue TTL without terminal input', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: START })
  const f = await fixture(ctx, true)
  await f.seed()
  const h = await heldHandoff(f)
  ctx.mock.timers.tick(1)
  await h.post()
  const queuedAt = h.queue().queuedAtMs
  await f.service.touchLivenessAsync('activity-lead', undefined, true)
  ctx.mock.timers.tick(180_000)
  f.pane.mode = 'partial'
  await h.retry()
  assert.equal(h.queue().deferredReason, 'target_pending_automated_wake_prompt')
  ctx.mock.timers.tick(30 * 60 * 1000 - (Date.now() - queuedAt))
  await h.retry()
  assert.equal(h.queue().queuedAtMs, queuedAt)
  assert.equal(h.queue().attempts, 0)
  ctx.mock.timers.tick(1)
  await h.retry()
  assert.equal(h.queue(), undefined, 'TTL bounds retained attention even while input remains protected')
  f.pane.mode = 'idle'
  await h.retry()
  assert.equal(f.calls.some(c => c[0] === 'paste-buffer' || c[0] === 'send-keys'), false)
})

for (const state of ['acknowledged', 'attention'] as const) {
  test(`addressed handoff retains ${state} cooldown without early delivery or retry exhaustion`, async ctx => {
    ctx.mock.timers.enable({ apis: ['Date'], now: START })
    const f = await fixture(ctx, true)
    if (state === 'acknowledged') {
      await f.seed()
      await acknowledgeLeadWake(f.db.getAdapter(), f.scope)
    } else {
      const slot = await reserveLeadWake(f.db.getAdapter(), f.input)
      assert.ok('token' in slot)
      await finishLeadWake(f.db.getAdapter(), f.scope, { ...slot, delivered: false, now: START })
    }
    const h = await heldHandoff(f)
    ctx.mock.timers.tick(1)
    await h.post()
    for (let i = 0; i < 7; i++) await h.retry()
    assert.ok(h.queue())
    assert.equal(h.queue().attempts, 0)
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer' || c[0] === 'send-keys'), false)
    ctx.mock.timers.tick(180_000)
    await h.retry()
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(h.queue(), undefined)
  })
}

test('retained cadence handoff is cancelled when recipient session changes', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: START })
  const f = await fixture(ctx, true)
  await f.seed()
  const h = await heldHandoff(f)
  ctx.mock.timers.tick(1)
  await h.post()
  assert.ok(h.queue())
  await f.service.startRuntimeSessionAsync({ workspaceId: f.scope.workspaceId, agentId: f.lead.id,
    sessionId: 'activity-lead-rotated', tmuxSessionName: 'tns-activity-lead', primaryWindowIndex: 0, primaryPaneId: '%920011' })
  assert.equal((await f.service.getAgentInstanceByIdAsync(f.lead.id))?.sessionId, 'activity-lead-rotated')
  await h.retry()
  assert.equal(h.queue(), undefined)
  assert.equal(f.calls.some(c => c[0] === 'paste-buffer' || c[0] === 'send-keys'), false)
})

test('genuine current-session work supersedes old pending wake and preserves newer unread attention', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: START })
  const f = await fixture(ctx)
  const old = await f.seed()
  ctx.mock.timers.tick(300_000)
  await reserveLeadWake(f.db.getAdapter(), { ...f.input, now: Date.now(), fingerprint: 'newest', taskId: 'newest-task' })
  // Latest attention changed at 300s, but the delivery generation still began at START.
  ctx.mock.timers.tick(1)
  await f.service.touchLivenessAsync('activity-lead', undefined, true)
  const topic = `workspace/${f.scope.workspaceId}/agent/${f.lead.id}`
  f.service.upsertSession({ id: topic, agent: 'system', metadata: { workspaceId: f.scope.workspaceId } })
  await f.service.addMessageAsync({ sessionId: topic, role: 'user', content: 'Still unread: new priority instruction' })
  const before = f.service.listChannelHistory(topic, 20)
  await f.reconcile()
  const slot = await readLeadWakeSlot(f.db.getAdapter(), f.scope)
  assert.equal(slot?.state, 'superseded', 'work retires only the old prompt, not the message body')
  assert.notEqual(slot?.token, old.token)
  assert.equal(slot?.latest_fingerprint, 'newest')
  assert.equal(slot?.latest_task_id, 'newest-task')
  assert.deepEqual(f.service.listChannelHistory(topic, 20), before, 'no channel ACK/history mutation')
  await finishLeadWake(f.db.getAdapter(), f.scope, { ...old, delivered: true, now: Date.now() })
  assert.equal((await readLeadWakeSlot(f.db.getAdapter(), f.scope))?.state, 'superseded', 'old completion is fenced')
  ctx.mock.timers.tick(180_000)
  assert.equal((await f.send()).ok, true, 'new addressed generation can use the ordinary delivery path')
  assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
  assert.equal((await f.send()).ok, false, 'new pending generation still coalesces')
})

for (const mode of ['none', 'heartbeat', 'local-action', 'foreign-session'] as const) {
  test(`pending slot survives ${mode} without genuine lead work`, async ctx => {
    ctx.mock.timers.enable({ apis: ['Date'], now: START })
    const f = await fixture(ctx)
    const old = await f.seed()
    ctx.mock.timers.tick(600_000)
    if (mode === 'heartbeat') await f.service.touchLivenessAsync('activity-lead')
    if (mode === 'local-action') f.service.noteAgentActionEvidence(f.lead.id)
    if (mode === 'foreign-session') await f.service.touchLivenessAsync('activity-dev', undefined, true)
    await f.reconcile()
    assert.equal((await readLeadWakeSlot(f.db.getAdapter(), f.scope))?.token, old.token)
    assert.equal((await f.send()).ok, false)
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer'), false)
  })
}

for (const mode of ['busy', 'draft', 'partial', 'modal'] as const) {
  test(`retirement does not bypass ${mode} terminal protection`, async ctx => {
    ctx.mock.timers.enable({ apis: ['Date'], now: START })
    const f = await fixture(ctx)
    await f.seed()
    ctx.mock.timers.tick(1)
    await f.service.touchLivenessAsync('activity-lead', undefined, true)
    ctx.mock.timers.tick(180_000)
    f.pane.mode = mode
    assert.equal((await f.send()).ok, false)
    assert.equal(f.calls.some(c => c[0] === 'paste-buffer' || c[0] === 'send-keys'), false)
  })
}

test('old activity cannot retire a newer delivery, wrong scope, invalid clocks or rotated session', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: START })
  const f = await fixture(ctx)
  const old = await f.seed()
  for (const activityAt of [NaN, 0, START, START + 1]) {
    await supersedeLeadWakeForActivity(f.db.getAdapter(), f.scope, activityAt, START)
    assert.equal((await readLeadWakeSlot(f.db.getAdapter(), f.scope))?.token, old.token)
  }
  for (const scope of [{ ...f.scope, workspaceId: 'foreign' }, { ...f.scope, agentId: f.dev.id },
    { ...f.scope, sessionId: 'foreign' }]) {
    await supersedeLeadWakeForActivity(f.db.getAdapter(), scope, START + 1, START + 1)
  }
  ctx.mock.timers.tick(1)
  await f.service.touchLivenessAsync('activity-lead', undefined, true)
  f.db.raw().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('rotated', f.lead.id)
  await f.reconcile()
  assert.equal((await readLeadWakeSlot(f.db.getAdapter(), f.scope))?.token, old.token)
  f.db.raw().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('activity-lead', f.lead.id)
  await f.reconcile()
  const fresh = await reserveLeadWake(f.db.getAdapter(), { ...f.input, now: START + 120_000, fingerprint: 'new' })
  assert.ok('token' in fresh)
  await beginLeadWakeDelivery(f.db.getAdapter(), f.scope, { ...fresh, now: START + 120_000 })
  await supersedeLeadWakeForActivity(f.db.getAdapter(), f.scope, START + 1, START + 120_001)
  assert.equal((await readLeadWakeSlot(f.db.getAdapter(), f.scope))?.token, fresh.token)
})

test('a delivery starting during the retirement read/update race keeps its pending token', async ctx => {
  const f = await fixture(ctx)
  const reservation = await reserveLeadWake(f.db.getAdapter(), f.input)
  assert.ok('token' in reservation)
  const sqlite = f.db.getAdapter().requireSqlite()
  const adapter = {
    engine: 'sqlite',
    requireSqlite: () => ({ prepare: (sql: string) => {
      if (sql.includes("SET state = 'superseded'")) {
        sqlite.prepare("UPDATE lead_wake_cadence SET state = 'pending', delivery_started_at = ? WHERE token = ?")
          .run(START + 2, reservation.token)
      }
      return sqlite.prepare(sql)
    } })
  } as unknown as StorageAdapter
  await supersedeLeadWakeForActivity(adapter, f.scope, START + 1, START + 3)
  const slot = await readLeadWakeSlot(f.db.getAdapter(), f.scope)
  assert.equal(slot?.token, reservation.token)
  assert.equal(slot?.state, 'pending')
})

test('reconciliation releases only old local receipts, retaining newer attention generations', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: START })
  const f = await fixture(ctx)
  await f.seed()
  const s = f.service as any
  s.pendingAcks.set('older', START)
  s.pendingWakeContexts.set('older', { workspaceId: f.scope.workspaceId, agentId: f.lead.id, target: 'older-target' })
  s.pendingAcks.set('newer', START + 2)
  const newer = { workspaceId: f.scope.workspaceId, agentId: f.lead.id, target: 'newer-target', injected: false }
  s.pendingWakeContexts.set('newer', newer)
  const attention = { reason: 'lead_attention_pending', fingerprint: 'newer-attention', at: START + 2 }
  s.leadWakeRefusals.set(`${f.scope.workspaceId}::${f.lead.id}`, attention)
  ctx.mock.timers.tick(1)
  await f.service.touchLivenessAsync('activity-lead', undefined, true)
  await f.reconcile()
  assert.equal(s.pendingWakeContexts.has('older'), false)
  assert.equal(s.pendingWakeContexts.get('newer'), newer)
  assert.equal(s.leadWakeRefusals.get(`${f.scope.workspaceId}::${f.lead.id}`), attention)
})
