process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sendTextToTargetWithEnterVerification, TmuxDeliveryFailed } from '../src/terminal/tmux-orchestrator.js'
import { MemoryService } from '../src/core/service.js'
import { evaluateAndInjectContextPolicyAsync } from '../src/core/context-policy.js'
import { recordCurrentCodexUsageAsync } from '../src/core/sessions.js'
import { codexCompactWriteRefusal, readProvenCodexUsageTail, sampleProvenCurrentCodexUsage, MAX_CODEX_USAGE_TAIL_BYTES } from '../src/core/context-current-usage.js'
import type { CodexResetSourceProof } from '../src/core/context-reset-source.js'
import type { TerminalBindingRecord } from '../src/core/terminal-binding-types.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { buildUsageBaseline } from '../src/core/context-usage-relief.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'

const epoch = 1_900_000_000_000
const event = (at: number, tokens = 76_000) => JSON.stringify({ type: 'event_msg', timestamp: new Date(at).toISOString(),
  payload: { type: 'token_count', info: { last_token_usage: { total_tokens: tokens }, model_context_window: 100_000 } } })

test('bounded proven tail accepts a new event and never lends freshness to an unchanged, stale or missing record', () => {
  const root = mkdtempSync(join(tmpdir(), 'cq-current-usage-'))
  const path = join(root, 'rollout-current.jsonl')
  try {
    writeFileSync(path, 'x'.repeat(MAX_CODEX_USAGE_TAIL_BYTES * 2) + '\n' + event(epoch) + '\n')
    const stat = statSync(path)
    const proof: CodexResetSourceProof = { path, device: stat.dev, inode: stat.ino, size: stat.size,
      nativeSessionId: 'native-current', generation: 'provider-generation' }
    const input = { proof, nowMs: epoch, processStartedAt: new Date(epoch - 600_000).toISOString() }
    assert.equal(Buffer.byteLength(readProvenCodexUsageTail(proof)!), MAX_CODEX_USAGE_TAIL_BYTES)
    const usage = sampleProvenCurrentCodexUsage(input, { renew: () => proof })!
    assert.equal(usage.pct, 76)
    assert.equal(usage.sourceEventAt, new Date(epoch).toISOString())
    assert.equal(sampleProvenCurrentCodexUsage({ ...input, nowMs: epoch + 10_000, previous: usage }, { renew: () => proof }), null)
    for (const stamp of [epoch - 60_001, epoch + 1, epoch - 600_001]) {
      assert.equal(sampleProvenCurrentCodexUsage(input, { renew: () => proof, readTail: () => event(stamp) }), null)
    }
    assert.equal(sampleProvenCurrentCodexUsage(input, { renew: () => proof, readTail: () => 'no usage event\n' }), null)
    assert.equal(sampleProvenCurrentCodexUsage(input, { renew: () => null }), null)
    for (const changed of [{ generation: 'replacement' }, { path: 'foreign' }, { inode: stat.ino + 1 }, { nativeSessionId: 'foreign' }]) {
      assert.equal(sampleProvenCurrentCodexUsage(input, { renew: () => ({ ...proof, ...changed }) }), null)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

async function fixture(ctx: TestContext, schedulerDisabled = true) {
  ctx.mock.timers.enable({ apis: ['Date'], now: epoch })
  const root = mkdtempSync(join(tmpdir(), 'cq-current-binding-'))
  const config = buildTestMemoryConfig({ dataDir: root, memoryDir: join(root, 'memory'), longTermMemoryPath: join(root, 'MEMORY.md'),
    events: { enabled: false, dir: join(root, 'events') }, snapshots: { dir: join(root, 'snapshots') } })
  const db = await createTestMemoryDb(config)
  const path = join(root, 'rollout-native-current.jsonl')
  const born = new Date(epoch - 600_000).toISOString()
  const evidence = { files: [path], probes: 0, providerStart: born, providerCommand: 'codex --no-daemon resume old-thread', writes: 0,
    preflightRefusals: [] as string[], schedulerFailures: [] as string[] }
  const service = new MemoryService(db, { ...config, dataDir: root, schedulerDisabled, backgroundTimersDisabled: true,
    runtimeLogger: { debug: () => {}, warn: (_component, name, data) => {
      if (name === 'idle-wake-workspace-failed') evidence.schedulerFailures.push(String(data?.error))
    }, error: () => {}, info: (_component, name, data) => {
      if (name === 'codex-compact-preflight-refused') evidence.preflightRefusals.push(String(data?.reason))
    } },
    hostMachineIdReader: () => 'private-current-usage',
    tmuxRunner: args => {
      if (['send-keys', 'paste-buffer', 'set-buffer'].includes(args[0])) evidence.writes++
      return { status: 0, stderr: '', stdout: args[0] === 'list-panes'
        ? '%990763\ttns-current-usage\t0\t1\tfixture\t/tmp\tcodex\t71010\t0\n'
        : args.at(-1) === '#{pane_pid}' ? '71010' : '' }
    },
    processLister: () => [{ pid: 71010, ppid: 1, command: 'zsh' },
      { pid: process.pid, ppid: 71010, command: 'node /fixture/codex resume old-thread' },
      { pid: 71012, ppid: process.pid, command: evidence.providerCommand }],
    processStartTimeReader: pid => pid === 71012 ? evidence.providerStart : born,
    contextResetCodexSessionsRoot: root,
    contextResetOpenFiles: pid => {
      assert.equal(pid, 71012)
      evidence.probes++
      return evidence.files.map(file => ({ path: file, device: statSync(file).dev, inode: statSync(file).ino }))
    } })
  ctx.after(async () => { try { await service.close() } finally { await db.close(); rmSync(root, { recursive: true, force: true }) } })
  const workspaceId = 'current-codex-usage'
  const workspace = await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Private usage', paths: [root],
    metadata: { contextPolicy: { mode: 'automatic', softPct: 75, leadSoftPct: 75, boundaryClearPct: 50, hardPct: 90 } } })
  const sessionId = 'runtime-old-thread'
  const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], model: 'gpt-6.1-sol', sessionId })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId, primaryPaneId: '%990763', tmuxSessionName: 'tns-current-usage', primaryWindowIndex: 0 })
  const binding = await service.createTerminalBinding({ workspaceId, agentId: agent.id, sessionId, tmuxPaneId: '%990763', tmuxSessionName: 'tns-current-usage', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  db.raw().prepare('UPDATE sessions SET pid = ?, process_start_time = ?, metadata_json = ? WHERE id = ?')
    .run(process.pid, born, JSON.stringify({ primaryPaneId: '%990763' }), sessionId)
  const write = (stamp: number, tokens = 76_000) => writeFileSync(path,
    JSON.stringify({ type: 'session_meta', payload: { id: 'native-current' } }) + '\n' + event(stamp, tokens) + '\n')
  const bindings = async () => service.listTerminalBindings(workspaceId)
  const refresh = async () => {
    const rows = await bindings()
    await (service as any).refreshCurrentCodexUsageAsync(workspaceId, rows, [agent])
    return rows
  }
  return { root, path, born, db, service, workspaceId, workspace, sessionId, agent, binding, evidence, write, bindings, refresh }
}

// Task 7673e586: routing preparation can use up the genuine heartbeat and sample TTLs
// before an acknowledged cycle reaches preflight. No wall-clock wait or real pane is used.
for (const source of ['current', 'replaced-provider', 'changed-session'] as const) {
  test(`READY compact renews evidence after slow routing preparation: ${source}`, async ctx => {
    const h = await fixture(ctx, false)
    h.service.upsertTaskList({ id: `work::workspace-${h.workspaceId}`, title: 'Private timing fixture' })
    h.write(Date.now(), 82_000)
    const baseline = (await h.refresh())[0].contextUsage!
    const store = { adapter: h.db.getAdapter() }
    const issued = await lifecycle.createCycle(store, { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: h.sessionId,
      bindingId: h.binding.id, tmuxPaneId: '%990763', family: 'codex', action: 'compact', mode: 'automatic', threshold: 75, pct: 82,
      baselineUsage: buildUsageBaseline(baseline, h.agent.model) })
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: h.agent.id, trigger: 'pre_compact',
      activeTaskId: 'private-task', status: 'in_progress', nextSteps: ['continue from durable source'] })
    assert.equal((await h.service.acknowledgeContextLifecycleCycleAsync({ workspaceId: h.workspaceId, cycleId: issued.id,
      agentId: h.agent.id, runtimeSessionId: h.sessionId, action: 'compact' })).ok, true)
    ctx.mock.timers.tick(15_000)
    h.write(Date.now(), 90_000)
    await h.refresh()
    const previousEventAt = (await h.bindings())[0].contextUsage!.sourceEventAt
    ctx.mock.timers.tick(61_000)
    const s = h.service as any
    let writes = 0
    s.sendWakeToBindingAsync = async (input: {
      prompt: string; allowBusyPaneDelivery: boolean; allowUserInputOverride: boolean
      deliveryFence: () => Promise<boolean>; onLifecycleCommandWrite: () => void
    }) => {
      assert.equal(input.prompt, '/compact')
      assert.equal(input.allowBusyPaneDelivery, false)
      assert.equal(input.allowUserInputOverride, false)
      if (!await input.deliveryFence()) return { ok: false, reason: 'claim_changed' }
      input.onLifecycleCommandWrite()
      writes++
      return { ok: true }
    }
    const current = async () => (await lifecycle.getCycle(store, issued.id))!
    await s.executeCodexCompactCycleAsync(await current(), h.agent, (await h.bindings())[0], 'tns-current-usage:0.1')
    assert.equal(writes, 0, 'preserve the original refusal of both aged inputs')
    assert.equal((await current()).lastOutcome, 'deferred:codex_compact_evidence_not_current')
    assert.equal(h.evidence.preflightRefusals.at(-1), 'binding_presence', 'identify the first rejecting branch')

    s.awaitRoleReadyWakesForWorkspaceAsync = async () => {}
    s.routeActionableOpenFindingsForWorkspaceAsync = async () => {}
    s.fillWorkspaceReadyBacklogAsync = async () => {
      ctx.mock.timers.tick(61_000)
      h.write(Date.now(), 90_000)
      if (source === 'changed-session') {
        h.db.raw().prepare('INSERT INTO sessions (id, agent, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run('replacement-session', 'codex', new Date().toISOString(), new Date().toISOString())
        h.db.raw().prepare('UPDATE terminal_bindings SET session_id = ? WHERE id = ?').run('replacement-session', h.binding.id)
      }
    }
    const refresh = s.refreshCurrentCodexUsageAsync.bind(h.service)
    let samplePasses = 0
    let providerReplacements = 0
    s.refreshCurrentCodexUsageAsync = async (...args: unknown[]) => {
      samplePasses++
      if (source === 'replaced-provider') {
        // Replace custody after the sample's initial proof, during its asynchronous
        // scope reads. A stable provider already present before sampling is valid.
        const readBinding = s.getTerminalBindingById.bind(h.service)
        s.getTerminalBindingById = async (id: string) => {
          const current = await readBinding(id)
          s.getTerminalBindingById = readBinding
          h.evidence.providerStart = new Date(Date.parse(h.born) + 1).toISOString()
          providerReplacements++
          return current
        }
      }
      return refresh(...args)
    }
    // End after the actual policy/lifecycle stage, before unrelated worker dispatch.
    // The workspace scan catches phase errors and releases its ownership in finally;
    // observe that boundary directly rather than expecting a propagated rejection.
    const end = new Error('private timing fixture reached worker dispatch')
    let dispatchBoundaryReached = 0
    s.getDispatchableAgentsAsync = async () => { dispatchBoundaryReached++; throw end }
    assert.equal(s.idleWakeWorkspaceScans.has(h.workspaceId), false, 'the fixture owns no overlapping workspace scan')
    await s.maybeWakeIdleAgentsForWorkspaceAsync(h.workspaceId)
    assert.equal(dispatchBoundaryReached, 1, 'the scan must finish the actual policy/lifecycle stage')
    assert.deepEqual(h.evidence.schedulerFailures, [end.message], 'only the deliberate boundary error is caught')
    assert.equal(s.idleWakeWorkspaceScans.has(h.workspaceId), false, 'finally releases the workspace scan')
    assert.equal(samplePasses, 1, 'one bounded sampler pass per workspace tick, never an extra retry')
    const after = await current()
    if (source === 'current') {
      assert.equal(writes, 1, 'fresh process and actual post-delay usage permit one compact')
      assert.equal(after.status, 'command_delivered')
      const row = (await h.bindings())[0]
      assert.equal(row.contextUsage?.sourceEventAt, new Date(Date.now()).toISOString())
      assert.equal(row.lastHeartbeatAt, new Date(Date.now()).toISOString(), 'the normal presence probe renewed liveness')
      await s.executeContextLifecycleCyclesAsync(h.workspace, await h.bindings(), [h.agent], [after])
      assert.equal(writes, 1, 'the consumed command is not replayed')
    } else {
      assert.equal(writes, 0, 'renewed presence never lends authority to replaced source custody')
      assert.equal(after.status, source === 'changed-session' ? 'superseded' : 'ready')
      if (source === 'replaced-provider') {
        assert.equal(providerReplacements, 1, 'provider custody changes during the actual sample scope reads')
        assert.equal((await h.bindings())[0].contextUsage?.sourceEventAt, previousEventAt, 'the replaced generation cannot commit its sample')
      }
      if (source === 'changed-session') {
        assert.equal((await h.bindings())[0].lastHeartbeatAt, h.binding.lastHeartbeatAt, 'no renewal after the expected recipient changed')
      }
    }
    assert.equal(h.evidence.writes, 0, 'all native command delivery remains injected')
  })
}

test('long-turn scheduler refresh crosses75 without notify; normal busy directive refusal and liveness remain intact', async ctx => {
  const h = await fixture(ctx)
  h.write(Date.now(), 74_000)
  const before = await h.service.getRuntimeSessionByIdAsync(h.sessionId)
  const initial = (await h.refresh())[0]
  assert.equal(initial.contextUsage?.pct, 74)
  const probes = h.evidence.probes
  ctx.mock.timers.tick(14_999)
  h.write(Date.now(), 76_000)
  assert.equal((await h.refresh())[0].contextUsage?.pct, 74)
  assert.equal(h.evidence.probes, probes, 'per-binding interval bounds process/file work')
  ctx.mock.timers.tick(1)
  const rows = await h.refresh()
  assert.equal(rows[0].contextUsage?.pct, 76)
  assert.equal(rows[0].status, 'stale', 'an aged heartbeat is still reported as aged; sampling renews no liveness')
  const directives: number[] = []
  await evaluateAndInjectContextPolicyAsync({ now: () => Date.now(), getLastDirective: () => undefined,
    setLastDirective: () => {}, recordCompactDirectiveEventAsync: async () => {},
    injectCompactDirectiveAsync: async input => { directives.push(input.pct); return { ok: false, reason: 'target_busy_before_insert' } }
  }, { workspace: h.workspace, agents: [h.agent], bindings: rows })
  assert.deepEqual(directives, [76], 'the existing protective policy sees the actual fresh measurement')
  const after = await h.service.getRuntimeSessionByIdAsync(h.sessionId)
  assert.equal(after?.lastHeartbeatAt, before?.lastHeartbeatAt)
  assert.equal(rows[0].lastHeartbeatAt, h.binding.lastHeartbeatAt)
  assert.equal(rows[0].updatedAt, h.binding.updatedAt)
  assert.equal(h.evidence.writes, 0)
  ctx.mock.timers.tick(15_000)
  assert.equal((await h.refresh())[0].contextUsage?.measuredAt, rows[0].contextUsage?.measuredAt, 'unchanged source record is not freshly relabelled')
})

test('long-turn usage observes the primary conversation beside an internal guardian rollout', async ctx => {
  const h = await fixture(ctx)
  h.write(Date.now(), 76_000)
  const guardian = join(h.root, 'rollout-guardian.jsonl')
  writeFileSync(guardian, JSON.stringify({ type: 'session_meta', payload: {
    id: 'native-guardian', source: { subagent: { other: 'guardian' } }
  } }) + '\n' + event(Date.now(), 99_000) + '\n')
  h.evidence.files = [guardian, h.path]
  const row = (await h.refresh())[0]
  assert.equal(row.contextUsage?.pct, 76, 'the guardian measurement must never replace the primary conversation usage')
  assert.equal(h.evidence.writes, 0)
})

for (const stored of ['stale', 'transport_dead'] as const) {
  test(`current usage refuses a durably ${stored} binding even with fresh provider proof`, async ctx => {
    const h = await fixture(ctx)
    h.write(Date.now(), 76_000)
    // A fresh heartbeat makes a stored 'stale' row read as 'live'; the commit must still refuse it.
    h.db.raw().prepare('UPDATE terminal_bindings SET status = ?, last_heartbeat_at = ? WHERE id = ?')
      .run(stored, new Date().toISOString(), h.binding.id)
    await h.refresh()
    const row = h.db.raw().prepare('SELECT status, context_usage_json AS usage FROM terminal_bindings WHERE id = ?').get(h.binding.id) as
      { status: string; usage: string | null }
    assert.equal(row.status, stored)
    assert.equal(row.usage, null, 'no measurement is recorded on a binding that is not stored live')
    assert.equal(h.evidence.writes, 0)
  })
}

for (const variant of ['no-open-file', 'ambiguous', 'stale', 'pre-process', 'future', 'dead-provider', 'wrong-provider', 'generation', 'binding', 'session', 'cross-workspace'] as const) {
  test(`current usage refuses ${variant} without a new measurement or input`, async ctx => {
    const h = await fixture(ctx)
    h.write(variant === 'stale' ? Date.now() - 60_001 : variant === 'pre-process' ? Date.now() - 600_001 : variant === 'future' ? Date.now() + 1 : Date.now())
    if (variant === 'no-open-file') h.evidence.files = []
    if (variant === 'dead-provider') h.evidence.providerStart = ''
    if (variant === 'wrong-provider') h.evidence.providerCommand = 'claude --resume foreign'
    if (variant === 'ambiguous') {
      const other = join(h.root, 'rollout-other.jsonl')
      writeFileSync(other, '{}\n')
      h.evidence.files.push(other)
    }
    if (variant === 'generation' || variant === 'binding' || variant === 'cross-workspace') {
      // Patch the real private reader through a typed view instead of widening the production API.
      const reader = h.service as unknown as { getTerminalBindingById(id: string): Promise<TerminalBindingRecord | null> }
      const original = reader.getTerminalBindingById.bind(h.service)
      reader.getTerminalBindingById = async id => {
        const current = await original(id)
        if (variant === 'generation') h.evidence.providerStart = new Date(epoch - 500_000).toISOString()
        return current && variant !== 'generation' ? { ...current, ...(variant === 'binding' ? { sessionId: 'foreign' } : { workspaceId: 'foreign' }) } : current
      }
    }
    if (variant === 'session') h.db.raw().prepare("UPDATE sessions SET status = 'planned_offline' WHERE id = ?").run(h.sessionId)
    await h.refresh()
    assert.equal((await h.bindings())[0].contextUsage, undefined)
    assert.equal(h.evidence.writes, 0)
  })
}

test('per-workspace pass limits failed native probes and advances remaining candidates fairly', async ctx => {
  const h = await fixture(ctx)
  h.evidence.files = []
  const before = h.evidence.probes
  const rows = [h.binding, { ...h.binding, id: 'unavailable-second' }, { ...h.binding, id: 'unavailable-third' }]
  await (h.service as any).refreshCurrentCodexUsageAsync(h.workspaceId, rows, [h.agent])
  assert.equal(h.evidence.probes - before, 2)
  await (h.service as any).refreshCurrentCodexUsageAsync(h.workspaceId, rows, [h.agent])
  assert.equal(h.evidence.probes - before, 3, 'the still-unprobed candidate is not starved behind cooldowns')
  await (h.service as any).refreshCurrentCodexUsageAsync(h.workspaceId, rows, [h.agent])
  assert.equal(h.evidence.probes - before, 3, 'unavailable sources also respect the interval')
})

test('exact measurement writer refuses a newer notify sample and replaced binding without refreshing liveness', async ctx => {
  const h = await fixture(ctx)
  const usage = { source: 'codex-rollout' as const, usedTokens: 76_000, windowTokens: 100_000, pct: 76,
    sourceEventAt: new Date().toISOString(), measuredAt: new Date().toISOString() }
  await h.service.recordContextUsageOnlyAsync({ agentId: h.agent.id, sessionId: h.sessionId, contextUsage: usage })
  const input = { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: h.sessionId, bindingId: h.binding.id,
    paneId: '%990763', ownerPid: process.pid, ownerStartedAt: h.born, contextUsage: { ...usage, pct: 75 } }
  const deps = (h.service as any).sessionsDeps()
  assert.equal(await recordCurrentCodexUsageAsync(deps, input), false, 'a concurrent newer sample is not overwritten')
  h.db.raw().prepare("UPDATE terminal_bindings SET status = 'replaced' WHERE id = ?").run(h.binding.id)
  assert.equal(await recordCurrentCodexUsageAsync(deps, { ...input, previousSourceEventAt: usage.sourceEventAt }), false)
  assert.equal((await h.bindings())[0].contextUsage?.pct, 76)
})

// Task 5ca7025c: an idle Codex pane appends no new usage event, so the newest one ages while staying
// current. The sampler re-proves that exact event under a separate timestamp; any appended byte or a
// native compaction ends the proof, and the event and collection times are never relabelled.
test('an idle rollout keeps its newest event provably current without relabelling it', async ctx => {
  const h = await fixture(ctx)
  h.write(Date.now(), 92_000)
  const first = (await h.refresh())[0].contextUsage!
  assert.equal(first.pct, 92)
  assert.equal(first.sourceSize, statSync(h.path).size, 'the proven size is recorded with the sample')
  assert.equal(first.quiescentVerifiedAt, undefined)

  ctx.mock.timers.tick(90_000)
  const idle = (await h.refresh())[0].contextUsage!
  assert.equal(idle.sourceEventAt, first.sourceEventAt)
  assert.equal(idle.measuredAt, first.measuredAt)
  assert.equal(idle.quiescentVerifiedAt, new Date(Date.now()).toISOString(), 'the same event is re-proven current at the idle tick')
  assert.equal(h.evidence.writes, 0)

  ctx.mock.timers.tick(15_000)
  writeFileSync(h.path, `${JSON.stringify({ type: 'compacted', timestamp: new Date(Date.now()).toISOString(), payload: { message: 'native' } })}\n`, { flag: 'a' })
  const compacted = (await h.refresh())[0].contextUsage!
  assert.equal(compacted.quiescentVerifiedAt, idle.quiescentVerifiedAt, 'a native compaction after the sample ends the proof')

  ctx.mock.timers.tick(15_000)
  h.write(Date.now() - 120_000, 50_000)
  const stale = (await h.refresh())[0].contextUsage!
  assert.equal(stale.pct, 92, 'a rewritten rollout with only an old event yields neither a sample nor a proof')
  assert.equal(stale.quiescentVerifiedAt, idle.quiescentVerifiedAt)
})

// Finding 83a91f78: the turn-end notify rewrites the row with the same newest event but no proven
// size. The idle sampler anchors that row first (no freshness claim), then proves it quiescent.
test('a notify-written row is anchored on the next idle pass and proven quiescent on the one after', async ctx => {
  const h = await fixture(ctx)
  h.write(Date.now(), 92_000)
  const sampled = (await h.refresh())[0].contextUsage!
  const notify = { ...sampled }
  delete notify.sourceSize
  const setRow = (usage: object) => h.db.raw().prepare('UPDATE terminal_bindings SET context_usage_json = ? WHERE id = ?')
    .run(JSON.stringify(usage), h.binding.id)
  setRow(notify)

  ctx.mock.timers.tick(90_000)
  const anchored = (await h.refresh())[0].contextUsage!
  assert.equal(anchored.sourceSize, statSync(h.path).size, 'anchored although the event is 90 s old')
  assert.equal(anchored.quiescentVerifiedAt, undefined, 'an anchor claims no freshness')
  assert.equal(anchored.sourceEventAt, notify.sourceEventAt)
  assert.equal(anchored.measuredAt, notify.measuredAt)

  ctx.mock.timers.tick(15_000)
  const proven = (await h.refresh())[0].contextUsage!
  assert.equal(proven.quiescentVerifiedAt, new Date(Date.now()).toISOString())
  assert.equal(h.evidence.writes, 0)

  // A notify carrying a different (older-looking) event is never proven as that event. The newer
  // proven event replaces it only as an anchor with no freshness claim (task fd97ff0b).
  setRow({ ...notify, sourceEventAt: new Date(Date.parse(notify.sourceEventAt!) - 1_000).toISOString() })
  ctx.mock.timers.tick(15_000)
  const foreign = (await h.refresh())[0].contextUsage!
  assert.equal(foreign.sourceEventAt, notify.sourceEventAt, 'only the actual newest proven event is kept')
  assert.equal(foreign.quiescentVerifiedAt, undefined)
})

// Finding 0840ca0b: authority that rests on a quiescence proof is re-proven at the final delivery
// fence. Bytes appended between the sampling pass and the command write end it with zero writes.
for (const change of ['unchanged', 'appended-event', 'native-compaction'] as const) {
  test(`a quiescence-authorized Codex compact ${change === 'unchanged' ? 'writes once over unchanged bytes' : `refuses ${change} before the write fence`}`, async ctx => {
    const h = await fixture(ctx)
    h.write(Date.now(), 82_000)
    const baseline = (await h.refresh())[0].contextUsage!
    const store = { adapter: h.db.getAdapter() }
    const issued = await lifecycle.createCycle(store, { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: h.sessionId,
      bindingId: h.binding.id, tmuxPaneId: '%990763', family: 'codex', action: 'compact', mode: 'automatic', threshold: 75, pct: 82,
      baselineUsage: buildUsageBaseline(baseline, h.agent.model) })
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: h.agent.id, trigger: 'pre_compact',
      activeTaskId: 'private-task', status: 'in_progress', nextSteps: ['continue from the durable task'] })
    assert.equal((await h.service.acknowledgeContextLifecycleCycleAsync({ workspaceId: h.workspaceId, cycleId: issued.id,
      agentId: h.agent.id, runtimeSessionId: h.sessionId, action: 'compact' })).ok, true)
    ctx.mock.timers.tick(15_000)
    h.write(Date.now(), 82_000)
    assert.equal((await h.refresh())[0].contextUsage?.quiescentVerifiedAt, undefined, 'a fresh post-checkpoint event')
    ctx.mock.timers.tick(90_000)
    const idle = (await h.refresh())[0].contextUsage!
    assert.equal(idle.quiescentVerifiedAt, new Date(Date.now()).toISOString(), 'authority now rests on the quiescence proof')
    // Pane liveness comes from presence heartbeats, which usage sampling never renews.
    h.db.raw().prepare("UPDATE terminal_bindings SET status = 'live', last_heartbeat_at = ? WHERE id = ?").run(new Date().toISOString(), h.binding.id)

    const s = h.service as unknown as {
      getWorkspaceById(id: string): unknown
      listAgentInstancesAsync(id: string): Promise<unknown[]>
      executeContextLifecycleCyclesAsync(workspace: unknown, bindings: unknown[], agents: unknown[], cycles: lifecycle.ContextLifecycleCycle[]): Promise<void>
      sendWakeToBindingAsync(input: { prompt: string; deliveryFence: () => Promise<boolean>; onLifecycleCommandWrite: () => void }): Promise<{ ok: boolean; reason?: string }>
    }
    let writes = 0
    s.sendWakeToBindingAsync = async input => {
      assert.equal(input.prompt, '/compact')
      if (change === 'appended-event') writeFileSync(h.path, `${event(Date.now() - 120_000, 82_000)}\n`, { flag: 'a' })
      if (change === 'native-compaction') writeFileSync(h.path, `${JSON.stringify({ type: 'compacted', timestamp: new Date(Date.now()).toISOString(), payload: { message: 'native' } })}\n`, { flag: 'a' })
      if (!await input.deliveryFence()) return { ok: false, reason: 'claim_changed' }
      input.onLifecycleCommandWrite()
      writes += 1
      return { ok: true }
    }
    await s.executeContextLifecycleCyclesAsync(s.getWorkspaceById(h.workspaceId), await h.bindings(),
      await s.listAgentInstancesAsync(h.workspaceId), [(await lifecycle.getCycle(store, issued.id))!])
    const after = (await lifecycle.getCycle(store, issued.id))!
    if (change === 'unchanged') {
      assert.equal(writes, 1, 'positive control: the unchanged proof authorizes exactly one write')
      assert.equal(after.status, 'command_delivered')
    } else {
      assert.equal(writes, 0, 'no command write once the proven bytes changed')
      assert.equal(after.status, 'ready')
      assert.equal(after.lastOutcome, 'deferred:claim_changed')
    }
    assert.equal(h.evidence.writes, 0)
  })
}

// Task fd97ff0b: a newest event first read after its TTL, or bytes appended after the sampled event,
// left the row frozen: the fresh path refused the age and quiescence refused the different event or
// size, so a ready compact deferred as codex_compact_evidence_not_current indefinitely. The sampler now
// anchors the newest proven event first (no freshness claim) and proves it quiescent on the next pass.
for (const stall of ['late-event', 'trailing-bytes'] as const) {
  test(`a ${stall} stall is anchored, then proven quiescent, before one compact write`, async ctx => {
    const h = await fixture(ctx)
    h.write(Date.now(), 82_000)
    const baseline = (await h.refresh())[0].contextUsage!
    const store = { adapter: h.db.getAdapter() }
    const issued = await lifecycle.createCycle(store, { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: h.sessionId,
      bindingId: h.binding.id, tmuxPaneId: '%990763', family: 'codex', action: 'compact', mode: 'automatic', threshold: 75, pct: 82,
      baselineUsage: buildUsageBaseline(baseline, h.agent.model) })
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: h.agent.id, trigger: 'pre_compact',
      activeTaskId: 'private-task', status: 'in_progress', nextSteps: ['continue from the durable task'] })
    assert.equal((await h.service.acknowledgeContextLifecycleCycleAsync({ workspaceId: h.workspaceId, cycleId: issued.id,
      agentId: h.agent.id, runtimeSessionId: h.sessionId, action: 'compact' })).ok, true)
    ctx.mock.timers.tick(15_000)
    h.write(Date.now(), 88_000)
    const sampled = (await h.refresh())[0].contextUsage!
    assert.equal(sampled.pct, 88, 'a fresh post-checkpoint event')
    if (stall === 'late-event') {
      // The turn's last event lands, but the sampler next reaches this pane after the event TTL.
      ctx.mock.timers.tick(15_000)
      writeFileSync(h.path, `${event(Date.now(), 90_000)}\n`, { flag: 'a' })
      ctx.mock.timers.tick(61_000)
    } else {
      // A non-usage record follows the sampled event, then the pane goes idle.
      writeFileSync(h.path, `${JSON.stringify({ type: 'event_msg', timestamp: new Date(Date.now()).toISOString(), payload: { type: 'task_complete' } })}\n`, { flag: 'a' })
      ctx.mock.timers.tick(61_000)
    }
    const anchored = (await h.refresh())[0].contextUsage!
    assert.equal(anchored.pct, stall === 'late-event' ? 90 : 88)
    assert.equal(anchored.sourceSize, statSync(h.path).size, 'anchored to the exact current bytes')
    assert.equal(anchored.quiescentVerifiedAt, undefined, 'an anchor claims no freshness')
    h.db.raw().prepare("UPDATE terminal_bindings SET status = 'live', last_heartbeat_at = ? WHERE id = ?").run(new Date().toISOString(), h.binding.id)

    const s = h.service as unknown as {
      getWorkspaceById(id: string): unknown
      listAgentInstancesAsync(id: string): Promise<unknown[]>
      executeContextLifecycleCyclesAsync(workspace: unknown, bindings: unknown[], agents: unknown[], cycles: lifecycle.ContextLifecycleCycle[]): Promise<void>
      sendWakeToBindingAsync(input: { prompt: string; deliveryFence: () => Promise<boolean>; onLifecycleCommandWrite: () => void }): Promise<{ ok: boolean; reason?: string }>
    }
    let writes = 0
    s.sendWakeToBindingAsync = async input => {
      assert.equal(input.prompt, '/compact')
      if (!await input.deliveryFence()) return { ok: false, reason: 'claim_changed' }
      input.onLifecycleCommandWrite()
      writes += 1
      return { ok: true }
    }
    const execute = async () => s.executeContextLifecycleCyclesAsync(s.getWorkspaceById(h.workspaceId), await h.bindings(),
      await s.listAgentInstancesAsync(h.workspaceId), [(await lifecycle.getCycle(store, issued.id))!])
    await execute()
    assert.equal(writes, 0, 'the anchor alone authorizes nothing')
    assert.equal((await lifecycle.getCycle(store, issued.id))!.lastOutcome, 'deferred:codex_compact_evidence_not_current')

    ctx.mock.timers.tick(15_000)
    const proven = (await h.refresh())[0].contextUsage!
    assert.equal(proven.quiescentVerifiedAt, new Date(Date.now()).toISOString(), 'the unchanged next pass proves quiescence')
    assert.equal(proven.sourceEventAt, anchored.sourceEventAt)
    h.db.raw().prepare("UPDATE terminal_bindings SET status = 'live', last_heartbeat_at = ? WHERE id = ?").run(new Date().toISOString(), h.binding.id)
    await execute()
    assert.equal(writes, 1, 'exactly one compact write at the receptive idle boundary')
    assert.equal((await lifecycle.getCycle(store, issued.id))!.status, 'command_delivered')
    assert.equal(h.evidence.writes, 0)
  })
}

test('a late anchor refuses an older, same-stamp-different, pre-process or later-compacted event', async ctx => {
  const h = await fixture(ctx)
  h.write(Date.now(), 88_000)
  const stored = (await h.refresh())[0].contextUsage!
  const setFile = (body: string) => writeFileSync(h.path, JSON.stringify({ type: 'session_meta', payload: { id: 'native-current' } }) + '\n' + body)
  const cases: Array<[string, () => string]> = [
    ['older event', () => `${event(Date.parse(stored.sourceEventAt!) - 1_000, 90_000)}\n`],
    ['same stamp, different usage', () => `${event(Date.parse(stored.sourceEventAt!), 90_000)}\n`],
    ['pre-process event', () => `${event(Date.parse(h.born) - 1, 90_000)}\n`],
    ['later native compaction', () => `${event(Date.now() - 61_000, 90_000)}\n${JSON.stringify({ type: 'compacted', timestamp: new Date(Date.now()).toISOString() })}\n`]
  ]
  for (const [name, body] of cases) {
    ctx.mock.timers.tick(61_000)
    setFile(body())
    const row = (await h.refresh())[0].contextUsage!
    assert.equal(row.pct, 88, name)
    assert.equal(row.sourceEventAt, stored.sourceEventAt, name)
  }
  assert.equal(h.evidence.writes, 0)
})

for (const state of ['active', 'idle', 'active-after-paste', 'stale', 'foreign', 'already-compacted'] as const) {
  test(`acknowledged compact with an idle-looking composer and native rollout ${state}`, async ctx => {
    const h = await fixture(ctx)
    const nativeId = state === 'foreign' ? 'different-thread' : 'native-current'
    h.db.raw().prepare('UPDATE sessions SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ primaryPaneId: '%990763', nativeSessionId: nativeId }), h.sessionId)
    h.service.upsertTaskList({ id: `work::workspace-${h.workspaceId}`, title: 'Private native turn replay' })
    h.write(epoch, 82_000)
    const baseline = (await h.refresh())[0].contextUsage!
    const store = { adapter: h.db.getAdapter() }
    const cycle = await lifecycle.createCycle(store, { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: h.sessionId,
      bindingId: h.binding.id, tmuxPaneId: '%990763', family: 'codex', action: 'compact', mode: 'automatic', threshold: 75, pct: 82,
      baselineUsage: buildUsageBaseline(baseline, h.agent.model) })
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: h.agent.id, trigger: 'pre_compact',
      activeTaskId: 'private-task', status: 'in_progress', nextSteps: ['resume from checkpoint'] })
    assert.equal((await h.service.acknowledgeContextLifecycleCycleAsync({ workspaceId: h.workspaceId, cycleId: cycle.id,
      agentId: h.agent.id, runtimeSessionId: h.sessionId, action: 'compact' })).ok, true)
    const read = async () => (await lifecycle.getCycle(store, cycle.id))!
    const checkpointAt = (await read()).checkpointAt
    const append = (row: unknown) => writeFileSync(h.path, JSON.stringify(row) + '\n', { flag: 'a' })
    const turn = (type: string, at: number) => append({ type: 'event_msg', timestamp: new Date(at).toISOString(),
      payload: { type, turn_id: 'incident-turn' } })
    const boundary = (at: number) => append({ type: 'compacted', timestamp: new Date(at).toISOString(), payload: { message: 'native' } })
    // Delta entered mid-turn native compaction 49 seconds before the placeholder passed the pane guard.
    ctx.mock.timers.tick(50_000)
    turn('task_started', state === 'stale' ? epoch - 700_000 : epoch - 311_489)
    if (state !== 'active') turn('task_complete', state === 'stale' ? epoch - 699_000 : epoch + 2000)
    if (state === 'already-compacted' || state === 'foreign') boundary(epoch + 3000)
    append(JSON.parse(event(Date.now(), 82_000)))
    await h.refresh()
    const writes: string[] = []
    const s = h.service as any
    s.sendWakeToBindingAsync = async (input: { prompt: string; deliveryFence(): Promise<boolean>;
      onLifecycleCommandWrite(): void; lifecycleWriteRefusal(): 'native_turn_active' | 'native_turn_unverified' | 'native_compact_observed' | null }) => {
      assert.equal(await input.deliveryFence(), true)
      let pasted = false
      let entered = false
      try {
        sendTextToTargetWithEnterVerification('%990763', input.prompt, args => {
          if (args[0] === 'paste-buffer') {
            writes.push('paste')
            pasted = true
            if (state === 'active-after-paste') turn('task_started', Date.now())
          }
          if (args[0] === 'send-keys') { writes.push('key'); entered = true }
          const screen = [entered ? '• Working (1s • esc to interrupt)' : 'Worked for 1m', '',
            `› ${entered || !pasted ? 'Ask Codex to do anything' : input.prompt}`, '', '  GPT-6.1-Sol · Context 82% used', '  ? for shortcuts', ''].join('\n')
          const stdout = args.includes('#{pane_width}:#{pane_height}') ? '100:24' : args[0] === 'capture-pane' ? screen : ''
          return { status: 0, stdout, stderr: '' }
        }, { family: 'codex', settleMs: 0, lifecycleWriteRefusal: input.lifecycleWriteRefusal, onTerminalWrite: input.onLifecycleCommandWrite })
        return { ok: true }
      } catch (error) {
        if (!(error instanceof TmuxDeliveryFailed)) throw error
        return { ok: false, reason: error.diagnostic.reason }
      }
    }
    const tick = async () => s.executeContextLifecycleCyclesAsync(h.workspace, await h.bindings(), [h.agent], [await read()])
    await tick()
    assert.deepEqual(writes, state === 'idle' ? ['paste', 'key'] : state === 'active-after-paste' ? ['paste'] : [])
    const after = await read()
    assert.equal(after.status, state === 'already-compacted' ? 'completed'
      : state === 'idle' || state === 'active-after-paste' ? 'command_delivered' : 'ready')
    if (state === 'active-after-paste') {
      writeFileSync(h.path, JSON.stringify({ type: 'session_meta', payload: { id: 'foreign-after-paste' } }) + '\n')
      boundary(Date.now())
      await tick()
      assert.equal((await read()).status, 'command_delivered')
      assert.deepEqual(writes, ['paste'])
    }
    if (state === 'active' || state === 'already-compacted') {
      if (state === 'active') {
        ctx.mock.timers.tick(19_000)
        boundary(Date.now())
      }
      await tick()
      const complete = await read()
      assert.equal(complete.completedAt, new Date(state === 'active' ? Date.now() : epoch + 3000).toISOString())
      assert.equal(complete.lastOutcome, 'completed:observed_native_boundary')
      assert.equal(complete.checkpointAt, checkpointAt)
      await tick()
      assert.deepEqual(await read(), complete)
      assert.deepEqual(writes, [])
    }
  })
}

test('native idle proof expires on append, source replacement, incomplete bytes or conflicting turn IDs', async ctx => {
  const h = await fixture(ctx)
  h.write(epoch)
  const marker = (type: string, turnId: string) => JSON.stringify({ type: 'event_msg', timestamp: new Date(epoch).toISOString(),
    payload: { type, turn_id: turnId } }) + '\n'
  const append = (data: string) => writeFileSync(h.path, data, { flag: 'a' })
  append(marker('task_started', 'one') + marker('task_complete', 'one'))
  const prove = () => {
    const stat = statSync(h.path)
    return { path: h.path, nativeSessionId: 'native-current', generation: 'owned', device: stat.dev, inode: stat.ino, size: stat.size }
  }
  const check = (renew = prove) => codexCompactWriteRefusal(prove(), renew, new Date(epoch - 1000).toISOString(), h.born, epoch)
  assert.equal(check(), null)
  assert.equal(check(() => ({ ...prove(), generation: 'replacement' })), 'native_turn_unverified')
  assert.equal(check(() => { append(marker('task_started', 'two')); return prove() }), 'native_turn_unverified')
  assert.equal(check(), 'native_turn_active')
  append(marker('task_complete', 'one'))
  assert.equal(check(), 'native_turn_unverified')
  append('{"type":"event_msg"')
  assert.equal(check(), 'native_turn_unverified')
})

for (const state of ['late-usage', 'unavailable-proof', 'changed-model', 'unknown-model', 'foreign-model',
  'foreign-after-submit', 'foreign-after-timeout'] as const) {
  test(`checkpointed compact precedes both routine delivery paths with ${state}`, async ctx => {
    const h = await fixture(ctx)
    const s = h.service as any
    const modelCanCompact = state === 'changed-model' || state === 'unknown-model'
    const foreignAfterWrite = state === 'foreign-after-submit' || state === 'foreign-after-timeout'
    h.db.raw().prepare('UPDATE sessions SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ primaryPaneId: '%990763', nativeSessionId: 'native-current' }), h.sessionId)
    await h.service.upsertTaskListAsync({ id: `work::workspace-${h.workspaceId}`, title: 'Private precedence replay' })
    h.write(epoch, 85_000)
    const baseline = (await h.refresh())[0].contextUsage!
    const store = { adapter: h.db.getAdapter() }
    const cycle = await lifecycle.createCycle(store, { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: h.sessionId,
      bindingId: h.binding.id, tmuxPaneId: '%990763', family: 'codex', action: 'compact', mode: 'automatic', threshold: 75, pct: 85,
      baselineUsage: state === 'unknown-model' ? null : buildUsageBaseline(baseline, h.agent.model) })
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: h.agent.id, trigger: 'pre_compact',
      activeTaskId: 'private-task', status: 'in_progress', nextSteps: ['resume after compact'] })
    assert.equal((await h.service.acknowledgeContextLifecycleCycleAsync({ workspaceId: h.workspaceId, cycleId: cycle.id,
      agentId: h.agent.id, runtimeSessionId: h.sessionId, action: 'compact' })).ok, true)
    const current = async () => (await lifecycle.getCycle(store, cycle.id))!
    const tick = async () => s.executeContextLifecycleCyclesAsync(h.workspace, await h.bindings(), [h.agent], [await current()])
    ctx.mock.timers.tick(1000)
    const append = (row: unknown) => writeFileSync(h.path, JSON.stringify(row) + '\n', { flag: 'a' })
    if (state === 'changed-model' || state === 'foreign-model') {
      if (state === 'foreign-model') writeFileSync(h.path, JSON.stringify({ type: 'session_meta', payload: { id: 'foreign-thread' } }) + '\n')
      append({ type: 'turn_context', timestamp: new Date().toISOString(), payload: { model: 'gpt-6.2-astra' } })
    }
    if (modelCanCompact) h.db.raw().prepare('UPDATE agent_instances SET model = ? WHERE id = ?')
      .run(state === 'changed-model' ? 'gpt-6.2-astra' : null, h.agent.id)
    const sourceEventAt = new Date(state === 'late-usage' || modelCanCompact ? Date.now() : epoch).toISOString()
    const windowTokens = state === 'changed-model' ? 200_000 : 100_000
    // Reproduce the persisted binding sample independently of the synthetic launcher's
    // old resume argument. The rollout proof below still verifies the active process.
    h.db.raw().prepare('UPDATE terminal_bindings SET context_usage_json = ? WHERE id = ?')
      .run(JSON.stringify({ source: 'codex-rollout', pct: 85, usedTokens: windowTokens * 0.85, windowTokens,
        calibrated: true, sourceEventAt, measuredAt: sourceEventAt }), h.binding.id)
    if (state === 'unavailable-proof') h.evidence.files = []
    const target = 'tns-current-usage:0.1'
    const binding = (await h.bindings())[0]
    const before = await current()
    const task = await h.service.createTaskAsync({ listId: `work::workspace-${h.workspaceId}`, title: 'Routine task dispatch',
      status: 'ready', actorAgent: 'human', metadata: { workspaceId: h.workspaceId, assignedAgentId: h.agent.id,
        requiredRoles: ['dev'], acceptanceCriteria: ['Preserve this assignment'], testPlan: ['Read the task after the refused wake'] } })
    const taskWake = { workspaceId: h.workspaceId, agent: h.agent, binding, target, taskId: task.id, reason: 'task_updated', title: task.title }
    const updatedTask = await s.sendWakeToBindingAsync(taskWake)
    assert.deepEqual(updatedTask, { ok: false, reason: 'automatic_compact_takes_precedence' })
    const unchangedTask = await s.getTaskByIdAsync(task.id)
    assert.equal(unchangedTask.status, 'ready')
    assert.equal(unchangedTask.metadata.assignedAgentId, h.agent.id)
    assert.equal(unchangedTask.metadata.wakeBackoff, undefined)
    assert.equal(await s.refuseRoutineWakeForCompactAsync({ ...taskWake, taskId: 'operator-prompt' }), null)
    assert.equal(await s.refuseRoutineWakeForCompactAsync({ ...taskWake, binding: { ...binding, id: 'foreign-binding' } }), null)
    assert.equal(s.deferredCompactCheckIns.size, 0, 'durable tasks remain in the existing assignment queue')
    s.resolveAgentTerminalWakeabilityAsync = async () => ({ binding, target, terminalWakeable: true })
    for (let count = 0; count < 2; count++) {
      const wake = await h.service.sendCheckInPromptAsync({ workspaceId: h.workspaceId, agentIds: [h.agent.id], caller: { kind: 'agent', agentId: h.agent.id } })
      assert.deepEqual(wake.sent, [])
      assert.equal(wake.refused[0]?.reason, 'automatic_compact_takes_precedence')
    }
    assert.equal(s.deferredCompactCheckIns.size, 1)
    assert.deepEqual(await current(), before, 'a routine refusal does not consume checkpoint authority')
    assert.equal(h.evidence.writes, 0)

    if (state === 'late-usage') ctx.mock.timers.tick(61_000)
    if (state === 'unavailable-proof') ctx.mock.timers.tick(301_000)
    h.db.raw().prepare("UPDATE terminal_bindings SET last_heartbeat_at = ? WHERE id = ?").run(new Date().toISOString(), binding.id)
    let compactCommands = 0
    if (modelCanCompact) {
      s.sendWakeToBindingAsync = async (input: { prompt: string; deliveryFence(): Promise<boolean>; onLifecycleCommandWrite(): void }) => {
        assert.equal(input.prompt, '/compact')
        assert.equal(await input.deliveryFence(), true)
        input.onLifecycleCommandWrite()
        compactCommands++
        return { ok: true }
      }
    }
    if (foreignAfterWrite) {
      await lifecycle.transitionCycle(store, cycle.id, ['ready'], 'command_delivered', 'command_delivered')
      if (state === 'foreign-after-timeout') {
        ctx.mock.timers.tick(301_000)
        await tick()
        assert.equal((await current()).lastOutcome, 'awaiting_operator:automatic_compact_native_boundary_unobserved')
      }
    }
    await tick()
    const after = await current()
    assert.equal(after.status, state === 'unavailable-proof' || state === 'foreign-after-timeout' ? 'awaiting_operator'
      : modelCanCompact || state === 'foreign-after-submit' ? 'command_delivered' : 'ready')
    assert.equal(after.lastOutcome, {
      'late-usage': 'deferred:codex_compact_evidence_not_current',
      'unavailable-proof': 'awaiting_operator:automatic_compact_usage_not_fresh_for_session',
      'changed-model': 'command_delivered',
      'unknown-model': 'command_delivered',
      'foreign-model': 'deferred:usage_not_fresh_for_session',
      'foreign-after-submit': 'command_delivered',
      'foreign-after-timeout': 'awaiting_operator:automatic_compact_native_boundary_unobserved'
    }[state])
    assert.equal(compactCommands, modelCanCompact ? 1 : 0)
    const deliveries: string[] = []
    let draft = true
    s.sendWakeToBindingAsync = async (input: { taskId: string; agent: { id: string }; binding: TerminalBindingRecord; target: string }) => {
      assert.equal(input.taskId, 'post-compact-check-in')
      assert.equal(input.agent.id, h.agent.id)
      assert.equal(input.binding.sessionId, h.sessionId)
      assert.equal(input.target, target)
      if (draft) return { ok: false, reason: 'user_input_present' }
      deliveries.push(input.agent.id)
      return { ok: true }
    }
    const retry = async () => s.retryDeferredCompactCheckInsAsync(h.workspace, await h.bindings(), [h.agent])
    await retry()
    assert.deepEqual(deliveries, [])
    h.evidence.files = [h.path]
    if (state === 'foreign-model' || foreignAfterWrite) {
      if (foreignAfterWrite) writeFileSync(h.path, JSON.stringify({ type: 'session_meta', payload: { id: 'foreign-thread' } }) + '\n')
      append({ type: 'compacted', timestamp: new Date().toISOString() })
      await tick()
      assert.equal((await current()).status, after.status, 'foreign boundary must never satisfy the deferred check-in')
      const fromHook = await h.service.observeContextResetAsync({ workspaceId: h.workspaceId, agentId: h.agent.id,
        sessionId: h.sessionId, source: 'native_boundary', action: 'compact', sourcePath: h.path })
      assert.deepEqual(fromHook.completedCycleIds, [])
      await retry()
      assert.deepEqual(deliveries, [])
      h.write(Date.now(), 85_000)
      append({ type: 'compacted', timestamp: new Date(Date.parse(before.issuedAt) - 1).toISOString() })
      await tick()
      assert.equal((await current()).status, after.status, 'a matching thread cannot reuse a pre-cycle boundary')
    }
    const observedAt = new Date(Date.now() + 1).toISOString()
    ctx.mock.timers.tick(1)
    append({ type: 'compacted', timestamp: observedAt })
    await tick()
    assert.equal((await current()).completedAt, observedAt)
    assert.equal((await current()).checkpointAt, before.checkpointAt)
    await retry()
    assert.equal(s.deferredCompactCheckIns.size, 1, 'draft defers the owed check-in')
    draft = false
    await retry()
    await retry()
    assert.deepEqual(deliveries, [h.agent.id])
  })
}

test('owned native profile updates missing and stale models across a canonical session alias', async ctx => {
  const h = await fixture(ctx)
  h.db.raw().prepare('UPDATE agent_instances SET model = NULL WHERE id = ?').run(h.agent.id)
  h.write(epoch)
  const appendProfile = (at: number, model: string) => writeFileSync(h.path, JSON.stringify({
    type: 'turn_context', timestamp: new Date(at).toISOString(), payload: { model, effort: 'high' }
  }) + '\n', { flag: 'a' })
  appendProfile(epoch, 'gpt-6-astra')
  const refresh = (thread?: string) => h.service.refreshCodexModelFromOwnedThreadAsync(h.workspaceId, h.agent.id, thread)
  assert.equal(await refresh('other-thread'), null)
  const recovered = await refresh('native-current')
  assert.equal(recovered?.model, 'gpt-6-astra')
  assert.equal(recovered?.metadata?.effortLevel, 'high')
  assert.equal(recovered?.metadata?.modelNativeSessionId, 'native-current')
  assert.equal(recovered?.sessionId, h.sessionId)
  ctx.mock.timers.tick(1000)
  appendProfile(Date.now(), 'gpt-6.2-astra')
  assert.equal((await refresh())?.model, 'gpt-6.2-astra')
  const side = join(h.root, 'rollout-child.jsonl')
  writeFileSync(side, JSON.stringify({ type: 'session_meta', payload: { id: 'child', source: { subagent: { thread_spawn: {} } } } }) + '\n')
  h.evidence.files = [side, h.path]
  assert.equal(await refresh(), null)
  h.evidence.files = [side]
  assert.equal(await refresh(), null)
  h.evidence.files = [h.path]
  h.evidence.providerStart = new Date(Date.now() - 10).toISOString()
  ctx.mock.timers.tick(1000)
  appendProfile(Date.now(), 'gpt-6.2-sol')
  h.db.raw().prepare('UPDATE sessions SET process_start_time = ? WHERE id = ?').run(new Date(epoch + 1).toISOString(), h.sessionId)
  assert.equal(await refresh(), null)
  assert.equal((await h.service.getAgentInstanceByIdAsync(h.agent.id))?.model, 'gpt-6.2-astra')
})

const compactCases: Array<{ name: string; missing?: boolean; model: string | null; legacy?: string; profileBeforeIssue?: boolean;
  window?: number; below?: boolean; busy?: boolean; submitted?: boolean }> = [
  { name: 'missing model and baseline', missing: true, model: null },
  { name: 'legacy missing-model disposition', missing: true, model: null, legacy: 'model' },
  { name: 'legacy missing-baseline disposition', model: 'gpt-6-astra', legacy: 'baseline' },
  { name: 'stale model before issuance', model: 'gpt-6-astra', profileBeforeIssue: true },
  { name: 'same-window switch', model: 'gpt-6.2-astra' },
  { name: 'larger window above threshold', model: 'gpt-6-astra', window: 110_000 },
  { name: 'larger window below threshold', model: 'gpt-6-astra', window: 200_000, below: true },
  { name: 'unchanged model', model: 'gpt-6.1-sol' },
  { name: 'busy pane with missing model', missing: true, model: null, busy: true },
  { name: 'larger window after prior command', model: 'gpt-6-astra', window: 200_000, submitted: true }
]

for (const scenario of compactCases) {
  test(`scheduler compact uses current usage independently of model: ${scenario.name}`, async ctx => {
    const h = await fixture(ctx, false)
    h.db.raw().prepare('UPDATE sessions SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ primaryPaneId: '%990763', nativeSessionId: 'native-current' }), h.sessionId)
    h.service.upsertTaskList({ id: `work::workspace-${h.workspaceId}`, title: 'Private model-independent compact fixture' })
    h.write(epoch, 82_000)
    const issuingUsage = (await h.refresh())[0].contextUsage!
    if (scenario.missing) {
      h.db.raw().prepare("UPDATE agent_instances SET model = NULL, metadata_json = json_remove(metadata_json, '$.model') WHERE id = ?").run(h.agent.id)
    }
    const append = (row: unknown) => writeFileSync(h.path, JSON.stringify(row) + '\n', { flag: 'a' })
    const profile = () => {
      if (scenario.model) append({ type: 'turn_context', timestamp: new Date().toISOString(),
        payload: { model: scenario.model, effort: 'high' } })
    }
    if (scenario.profileBeforeIssue) profile()
    ctx.mock.timers.tick(1000)
    const store = { adapter: h.db.getAdapter() }
    const cycle = await lifecycle.createCycle(store, { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: h.sessionId,
      bindingId: h.binding.id, tmuxPaneId: '%990763', family: 'codex', action: 'compact', mode: 'automatic', threshold: 75, pct: 82,
      baselineUsage: scenario.missing || scenario.legacy === 'baseline' ? null : buildUsageBaseline(issuingUsage, h.agent.model) })
    await h.service.captureCheckpoint({ workspaceId: h.workspaceId, actorAgentId: h.agent.id, trigger: 'pre_compact',
      activeTaskId: 'private-task', status: 'in_progress', nextSteps: ['retain the original checkpoint'] })
    assert.equal((await h.service.acknowledgeContextLifecycleCycleAsync({ workspaceId: h.workspaceId, cycleId: cycle.id,
      agentId: h.agent.id, runtimeSessionId: h.sessionId, action: 'compact' })).ok, true)
    const read = async () => (await lifecycle.getCycle(store, cycle.id))!
    const ready = await read()
    if (scenario.legacy) await lifecycle.transitionCycle(store, cycle.id, ['ready'], 'awaiting_operator',
      `awaiting_operator:recovery_${scenario.legacy}_missing`)
    if (scenario.submitted) await lifecycle.transitionCycle(store, cycle.id, ['ready'], 'command_delivered',
      'command_submission_uncertain:fixture')

    ctx.mock.timers.tick(15_000)
    if (!scenario.profileBeforeIssue) profile()
    const usage = JSON.parse(event(Date.now(), 95_000))
    usage.payload.info.model_context_window = scenario.window ?? 100_000
    append(usage)
    const nativeTurn = (type: 'task_started' | 'task_complete') => append({ type: 'event_msg',
      timestamp: new Date().toISOString(), payload: { type, turn_id: 'combined-turn' } })
    nativeTurn('task_started')
    if (!scenario.busy) nativeTurn('task_complete')

    const s = h.service as any
    s.awaitRoleReadyWakesForWorkspaceAsync = async () => {}
    s.routeActionableOpenFindingsForWorkspaceAsync = async () => {}
    s.fillWorkspaceReadyBacklogAsync = async () => {}
    const boundary = new Error('private compact fixture reached worker dispatch')
    s.getDispatchableAgentsAsync = async () => { throw boundary }
    let writes = 0
    s.sendWakeToBindingAsync = async (input: { prompt: string; deliveryFence(): Promise<boolean>; lifecycleWriteRefusal(): string | null; onLifecycleCommandWrite(): void }) => {
      assert.equal(input.prompt, '/compact')
      if (!await input.deliveryFence()) return { ok: false, reason: 'fence_refused' }
      const refusal = input.lifecycleWriteRefusal()
      if (refusal) return { ok: false, reason: refusal }
      input.onLifecycleCommandWrite()
      writes++
      return { ok: true }
    }
    const tick = () => s.maybeWakeIdleAgentsForWorkspaceAsync(h.workspaceId)
    await tick()
    assert.deepEqual(h.evidence.schedulerFailures, [boundary.message])
    const registry = await h.service.getAgentInstanceByIdAsync(h.agent.id)
    assert.equal(registry?.model ?? null, scenario.model)
    if (scenario.model) assert.equal(registry?.metadata?.effortLevel, 'high')
    let after = await read()
    assert.equal(after.id, cycle.id)
    assert.equal(after.checkpointAt, ready.checkpointAt)
    assert.equal(after.completedAt, undefined, 'pressure changes are not reset evidence')
    if (scenario.below) {
      assert.equal(writes, 0)
      assert.equal(after.status, 'superseded')
      assert.equal(after.lastOutcome, 'superseded:usage_below_cycle_threshold')
      assert.deepEqual(await lifecycle.listOpenCycles(store, h.workspaceId), [])
      return
    }
    if (scenario.busy) {
      assert.equal(writes, 0)
      assert.equal(after.status, 'ready')
      assert.equal(after.lastOutcome, 'deferred:native_turn_active')
      nativeTurn('task_complete')
      await tick()
      after = await read()
    }
    assert.equal(after.status, 'command_delivered', after.lastOutcome)
    assert.equal(writes, scenario.submitted ? 0 : 1)
    await tick()
    assert.equal(writes, scenario.submitted ? 0 : 1, 'settled submission has no replay authority')
    ctx.mock.timers.tick(1)
    const observedAt = new Date(Date.now()).toISOString()
    append({ type: 'compacted', timestamp: observedAt, payload: {} })
    await tick()
    after = await read()
    assert.equal(after.status, 'completed')
    assert.equal(after.completedAt, observedAt)
    assert.equal(after.checkpointAt, ready.checkpointAt)
    assert.equal(writes, scenario.submitted ? 0 : 1)
  })
}
