process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { buildUsageBaseline } from '../src/core/context-usage-relief.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { formatCompactDirective, lifecycleDriver, type ContextPolicyDeps } from '../src/core/context-policy.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'

type Delivery = {
  prompt?: string; workspaceId: string; taskId: string; title: string; reason: string
  agent: unknown; binding: unknown; target: string; overrideUnackableWake?: boolean
  allowBusyPaneDelivery?: boolean; allowUserInputOverride?: boolean
  deliveryFence?: () => Promise<boolean>; renewDeliveryFenceAfterHold?: boolean
  onLifecycleCommandWrite?: () => void
}
type Internals = {
  getWorkspaceById(workspaceId: string): unknown
  listAgentInstancesAsync(workspaceId: string): Promise<unknown[]>
  contextPolicyDeps(): ContextPolicyDeps
  executeContextLifecycleCyclesAsync(workspace: unknown, bindings: unknown[], agents: unknown[], cycles: lifecycle.ContextLifecycleCycle[]): Promise<void>
  sendWakeToBindingAsync(input: Delivery): Promise<{ ok: boolean; reason?: string }>
  refuseHeldWorkspaceWakeAtDeliveryAsync(input: Delivery): Promise<{ ok: false; reason: string } | null>
}

async function fixture(ctx: TestContext, issuedMode: 'automatic' | 'advisory' = 'automatic') {
  ctx.mock.timers.enable({ apis: ['Date'], now: 1_900_000_000_000 })
  const root = mkdtempSync(join(tmpdir(), 'codorq-398-composition-bridge-'))
  let db: Awaited<ReturnType<typeof createTestMemoryDb>> | undefined
  let service: MemoryService | undefined
  ctx.after(async () => {
    try { await service?.close() } finally {
      try { await db?.close() } finally { rmSync(root, { recursive: true, force: true }) }
    }
  })
  const config = buildTestMemoryConfig({ dbEngine: 'sqlite', dbPath: ':memory:', dataDir: root,
    memoryDir: join(root, 'memory'), longTermMemoryPath: join(root, 'MEMORY.md'),
    events: { enabled: false, dir: join(root, 'events') }, snapshots: { dir: join(root, 'snapshots') } })
  db = await createTestMemoryDb(config)
  const calls: string[][] = []
  const paneId = '%990398'
  const sessionName = 'tns-composition-private'
  const target = `${sessionName}:0.1`
  const provider = providerProcessFixture([{ id: paneId, session: sessionName, family: 'codex', index: 1 }])
  const capture = createPaneCaptureStub({ codexTurnEvidence: true })
  const rolloutPath = join(root, 'rollout-native-boundary.jsonl')
  service = new MemoryService(db, { ...config, dataDir: root, schedulerDisabled: true, backgroundTimersDisabled: true,
    wakeInputRecheckDelayMs: 0, tmuxDeliverySleeper: () => {}, hostMachineIdReader: () => 'private-composition-host',
    processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader,
    contextResetCodexSessionsRoot: root,
    contextResetOpenFiles: pid => {
      assert.equal(pid, process.pid)
      if (!existsSync(rolloutPath)) return []
      const stat = statSync(rolloutPath)
      return [{ path: rolloutPath, device: stat.dev, inode: stat.ino }]
    },
    tmuxRunner: args => {
      calls.push([...args])
      if (args.includes('#{pane_width}:#{pane_height}')) return { status: 0, stdout: '32:10', stderr: '' }
      if (args.includes('#{pane_current_command}')) return { status: 0, stdout: 'codex', stderr: '' }
      return provider.evidence(args) ?? capture(args) ?? { status: 0, stdout: '', stderr: '' }
    } })
  const workspaceId = 'composition-private'
  const policy = { mode: issuedMode, softPct: 75, leadSoftPct: 75, hardPct: 90, boundaryClearPct: 50 }
  service.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [root], metadata: { contextPolicy: policy } })
  service.upsertTaskList({ id: `work::workspace-${workspaceId}`, title: 'Private composition tasks' })
  const sessionId = randomUUID()
  const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], model: 'gpt-6.1-sol', sessionId })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId,
    tmuxSessionName: sessionName, primaryWindowIndex: 0, primaryPaneId: paneId })
  const binding = await service.createTerminalBinding({ workspaceId, agentId: agent.id, sessionId,
    tmuxSessionName: sessionName, tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: paneId })
  // Owned fixture metadata supplies a native conversation. This is not a real
  // hook/process-backed MCP enrollment or authenticated network transport proof.
  const row = db.raw().prepare('SELECT metadata_json FROM sessions WHERE id = ?').get(sessionId) as { metadata_json: string }
  db.raw().prepare('UPDATE sessions SET metadata_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...JSON.parse(row.metadata_json || '{}'), nativeSessionId: sessionId }), sessionId)
  const transportSessionId = 'private-composition-transport'
  await service.bindMcpTransportSessionAsync({ transportSessionId, runtimeSessionId: sessionId })
  const usage = {
    usedTokens: 160_000, windowTokens: 200_000, pct: 80, source: 'codex-rollout' as const, calibrated: true,
    measuredAt: new Date().toISOString(), sourceEventAt: new Date().toISOString() }
  await service.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId, contextUsage: usage })
  const store = { adapter: db.getAdapter() }
  const cycle = await lifecycle.createCycle(store, { workspaceId, agentId: agent.id, sessionId,
    bindingId: binding.id, tmuxPaneId: paneId, family: 'codex', action: 'compact', mode: issuedMode, threshold: 75, pct: 80,
    baselineUsage: buildUsageBaseline(usage, agent.model) })
  const identity = { workspaceId, agentId: agent.id, runtimeSessionId: sessionId, transportSessionId }
  const offer = await service.contextDirectiveProtocolAsync({ ...identity, operation: 'offer' })
  if (!offer.ok || !('challenge' in offer)) throw new Error('Expected own-session contract offer')
  assert.match(offer.instructions, /capture_checkpoint/)
  assert.equal((await service.contextDirectiveProtocolAsync({ ...identity, operation: 'ack', challenge: offer.challenge, contractDigest: offer.contractDigest })).ok, true)
  const internal = service as unknown as Internals
  const current = async () => (await lifecycle.getCycle(store, cycle.id))!
  const execute = async () => internal.executeContextLifecycleCyclesAsync(internal.getWorkspaceById(workspaceId),
    await service!.listTerminalBindings(workspaceId), await internal.listAgentInstancesAsync(workspaceId), [await current()])
  const checkpoint = async () => {
    await service!.captureCheckpoint({ workspaceId, actorAgentId: agent.id, trigger: 'pre_compact', activeTaskId: 'private-bridge-task',
      status: 'in_progress', nextSteps: ['resume exact composed work'], touchedFiles: ['private-source.ts'] })
    const written = await service!.getLatestAgentCheckpoint({ workspaceId, agentId: agent.id })
    assert.ok(written?.recordId, 'actual service capture persisted a per-agent checkpoint')
    const ack = await service!.acknowledgeContextLifecycleCycleAsync({ workspaceId, agentId: agent.id, runtimeSessionId: sessionId,
      cycleId: cycle.id, action: 'compact' })
    ctx.mock.timers.tick(1)
    await service!.heartbeatRuntimeSessionAsync({ agentId: agent.id, sessionId, contextUsage: { ...usage,
      measuredAt: new Date().toISOString(), sourceEventAt: new Date().toISOString() } })
    return ack
  }
  calls.length = 0
  return { root, rolloutPath, db, service, internal, calls, cycle, agent, binding, identity, store, target, paneId, execute, checkpoint, current,
    automatic: () => service!.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [root], metadata: { contextPolicy: { ...policy, mode: 'automatic' } } }),
    advisory: () => service!.upsertWorkspace({ id: workspaceId, title: workspaceId, paths: [root], metadata: { contextPolicy: { ...policy, mode: 'advisory' } } }) }
}

for (const issuedMode of ['automatic', 'advisory'] as const) {
  test(`composed ${issuedMode} opaque lookup, written checkpoint, public ACK and claimed driver agree`, async ctx => {
    const f = await fixture(ctx, issuedMode)
    f.automatic()
    let signal = ''
    let writes = 0
    f.internal.sendWakeToBindingAsync = async input => {
      if (input.prompt === '/compact') {
        const claimed = await f.current()
        assert.match(claimed.lastOutcome!, /^command_claim:/, 'claim persisted before the first command write')
        assert.equal(claimed.mode, 'automatic')
        assert.ok(await input.deliveryFence?.())
        assert.ok(input.onLifecycleCommandWrite)
        input.onLifecycleCommandWrite()
        writes += 1
        return { ok: false, reason: 'prompt_consumed_without_submitted_turn' }
      }
      if (!input.prompt?.includes('@')) return { ok: false, reason: 'prompt_exceeds_composer_budget' }
      assert.equal(input.allowBusyPaneDelivery, false)
      assert.equal(input.allowUserInputOverride, false)
      assert.equal(input.renewDeliveryFenceAfterHold, true)
      assert.ok(await input.deliveryFence?.())
      signal = input.prompt
      return { ok: true }
    }
    const deps = f.internal.contextPolicyDeps()
    const driver = lifecycleDriver('automatic', 'codex', 'compact', issuedMode)
    const result = await deps.injectCompactDirectiveAsync({ agent: f.agent, binding: f.binding, cycleId: f.cycle.id,
      prompt: formatCompactDirective(80, { id: f.cycle.id, driver }, 'codex'), pct: 80, threshold: 75, action: 'soft' })
    assert.equal(result.ok, true)
    assert.equal(await lifecycle.markCycleDelivered(f.store, f.cycle.id), true)
    const selector = /^codorq-compact: @([A-Za-z0-9_-]{8})$/.exec(signal)?.[1]
    assert.ok(selector)
    const read = await f.service.contextDirectiveProtocolAsync({ ...f.identity, operation: 'read', selector, action: 'compact' })
    if (!read.ok || !('envelope' in read) || !read.envelope) throw new Error('Expected exact full envelope')
    assert.equal(read.envelope.contextLifecycleCycleId, f.cycle.id)
    assert.equal(read.envelope.driver, driver)
    assert.equal((await f.current()).acknowledgedAt, undefined, 'protocol read never acknowledges the cycle')
    const ack = await f.checkpoint()
    if (!ack.ok) throw new Error(ack.reason)
    assert.equal(ack.driver, driver)
    await Promise.all([f.execute(), f.execute()])
    await f.execute()
    assert.equal(writes, issuedMode === 'automatic' ? 1 : 0)
    assert.equal((await f.current()).mode, issuedMode)
    if (issuedMode === 'advisory') {
      assert.equal((await f.current()).status, 'awaiting_operator')
      assert.equal((await f.current()).lastOutcome, 'awaiting_operator:issued_manual_mode')
    } else {
      assert.equal((await f.current()).status, 'command_delivered')
      assert.match((await f.current()).lastOutcome!, /^command_submission_uncertain:/)
      ctx.mock.timers.tick(1)
      const path = f.rolloutPath
      writeFileSync(path, [JSON.stringify({ type: 'session_meta', payload: { id: f.identity.runtimeSessionId } }),
        JSON.stringify({ type: 'compacted', timestamp: new Date().toISOString(), payload: {} })].join('\n'))
      assert.equal((await f.service.observeContextResetAsync({ workspaceId: f.identity.workspaceId, agentId: f.agent.id,
        sessionId: f.identity.runtimeSessionId, source: 'native_boundary', action: 'compact', sourcePath: path })).ok, true)
      assert.equal((await f.current()).status, 'completed')
      const receipt = f.db.raw().prepare('SELECT revoked_at FROM context_directive_protocol').get() as { revoked_at: string | null }
      assert.ok(receipt.revoked_at, 'the observed boundary also revokes the loaded protocol')
    }
  })
}

test('actual protected dispatch renews an opaque receipt after the awaited hold read', async ctx => {
  const f = await fixture(ctx)
  // Use the actual policy callback to materialize an exact opaque envelope; only
  // its first full/signal delivery is doubled, then restore the real dispatcher.
  const send = f.internal.sendWakeToBindingAsync.bind(f.service)
  let signal = ''
  let fence: (() => Promise<boolean>) | undefined
  f.internal.sendWakeToBindingAsync = async input => {
    if (!input.prompt?.includes('@')) return { ok: false, reason: 'prompt_exceeds_composer_budget' }
    signal = input.prompt
    fence = input.deliveryFence
    return { ok: true }
  }
  await f.internal.contextPolicyDeps().injectCompactDirectiveAsync({ agent: f.agent, binding: f.binding, cycleId: f.cycle.id,
    prompt: 'full checkpoint contract', pct: 80, threshold: 75, action: 'soft' })
  f.internal.sendWakeToBindingAsync = send
  assert.ok(signal && fence)
  let fencePassed = false
  let renewed = false
  let fences = 0
  const held = f.internal.refuseHeldWorkspaceWakeAtDeliveryAsync.bind(f.service)
  f.internal.refuseHeldWorkspaceWakeAtDeliveryAsync = async input => {
    const result = await held(input)
    if (fencePassed && !renewed) {
      renewed = true
      await f.service.contextDirectiveProtocolAsync({ ...f.identity, operation: 'offer' })
    }
    return result
  }
  f.calls.length = 0
  const result = await send({ workspaceId: f.identity.workspaceId, agent: f.agent, binding: f.binding, target: f.target,
    prompt: signal, taskId: `context-compact:${f.agent.id}`, title: 'Opaque checkpoint', reason: 'context_compact_soft',
    overrideUnackableWake: true, allowBusyPaneDelivery: false, allowUserInputOverride: false, renewDeliveryFenceAfterHold: true,
    deliveryFence: async () => { fences += 1; const ok = await fence!(); fencePassed ||= ok; return ok } })
  assert.equal(renewed, true, 'contract reload occurs after an actual awaited protected hold check')
  assert.ok(fences >= 2, 'post-hold renewal observes the lost receipt')
  assert.equal(result.ok, false)
  assert.deepEqual(f.calls.filter(args => ['set-buffer', 'paste-buffer', 'send-keys'].includes(args[0])), [])
})

test('actual command dispatch keeps a policy change in the hold await before its final claim fence', async ctx => {
  const f = await fixture(ctx)
  const ack = await f.checkpoint()
  assert.ok(ack.ok)
  let changed = false
  const held = f.internal.refuseHeldWorkspaceWakeAtDeliveryAsync.bind(f.service)
  f.internal.refuseHeldWorkspaceWakeAtDeliveryAsync = async input => {
    const result = await held(input)
    if (input.onLifecycleCommandWrite && !changed) {
      assert.match((await f.current()).lastOutcome!, /^command_claim:/)
      changed = true
      f.advisory()
    }
    return result
  }
  f.calls.length = 0
  await f.execute()
  assert.equal(changed, true, 'actual claimed command reaches the hold boundary')
  assert.equal((await f.current()).status, 'ready')
  assert.match((await f.current()).lastOutcome!, /^deferred:/)
  assert.deepEqual(f.calls.filter(args => ['set-buffer', 'paste-buffer', 'send-keys'].includes(args[0])), [])
  await f.execute()
  assert.equal((await f.current()).status, 'awaiting_operator')
})
