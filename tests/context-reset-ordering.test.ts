process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, cpSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { parseContextResetBoundary } from '../src/core/context-reset-evidence.js'
import { evaluateAndInjectContextPolicyAsync, deriveContextLifecycleChecks } from '../src/core/context-policy.js'
import { sampleCodexContextUsage } from '../src/core/context-measurement.js'
import { createTestMemoryDb } from './support/memory-db.js'

const at = (offset = 0) => new Date(Date.now() + offset).toISOString()
const engines = [{ name: 'sqlite', overrides: {} }]
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n')
const native = (sessionId: string, observedAt: string) => jsonl(
  { type: 'session_meta', payload: { id: sessionId } },
  { type: 'compacted', timestamp: observedAt, payload: { message: 'summary' } }
)

for (const engine of engines) {
  async function fixture(family: 'codex' | 'claude' | 'antigravity' = 'codex') {
    const db = await createTestMemoryDb(structuredClone(engine.overrides))
    const service = new MemoryService(db, {
      namespace: 'work', policy: 'default', sensitivity: 'private', redactSensitive: false,
      backgroundTimersDisabled: true,
      semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
      // Pane snapshots and the provider tree describe the same initial client. The child Node
      // caller below remains distinct, so wrong ancestry and recycled-generation controls still run.
      tmuxRunner: args => ({ status: 0, stderr: '', stdout: args[0] === 'list-panes'
        ? `%900007\ttns-fixture\t0\t7\tfixture\t/tmp\t${family}\t71010\t0\n`
        : args.at(-1) === '#{pane_pid}' ? '71010' : '' }),
      processStartTimeReader: () => '2026-10-03T00:00:00.000Z',
      processLister: () => [{ pid: 71010, ppid: 1, command: 'zsh' }, { pid: process.pid, ppid: 71010, command: family }, { pid: 71013, ppid: process.pid, command: 'node' }]
    })
    const workspaceId = 'ws-reset-reconciliation'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'reset', paths: ['/tmp/reset'] })
    const agent = await service.registerAgentInstance({ workspaceId, family, roles: ['dev'], sessionId: 'sess-old' })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: 'sess-old', primaryPaneId: '%900007', tmuxSessionName: 'tns-fixture', primaryWindowIndex: 0 })
    const binding = await service.createTerminalBinding({ workspaceId, agentId: agent.id, sessionId: 'sess-old', tmuxPaneId: '%900007', tmuxSessionName: 'tns-fixture', tmuxWindowIndex: 0, tmuxPaneIndex: 7 })
    const deps = { adapter: db.getAdapter() }
    const run = async (sql: string, values: unknown[]) => {
      if (deps.adapter.engine === 'sqlite') deps.adapter.requireSqlite().prepare(sql).run(...values as never[])
      else { let n = 0; await deps.adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++n}`), values) }
    }
    // Isolated fixture rows model an already-verified SessionStart client, not production registration.
    await run('UPDATE sessions SET pid = ?, process_start_time = ?, metadata_json = ? WHERE id = ?', [process.pid, '2026-10-03T00:00:00.000Z', JSON.stringify({ primaryPaneId: '%900007' }), 'sess-old'])
    const create = async (action: 'compact' | 'clear' = 'compact', status: lifecycle.ContextLifecycleStatus = 'awaiting_operator') => {
      const c = await lifecycle.createCycle(deps, { workspaceId, agentId: agent.id, sessionId: 'sess-old', bindingId: binding.id, tmuxPaneId: '%900007', family, action, mode: 'advisory', threshold: 75, pct: 88 })
      await run('UPDATE context_lifecycle_cycles SET issued_at = ? WHERE id = ?', [at(-1000), c.id])
      if (status !== 'pending') await lifecycle.transitionCycle(deps, c.id, ['pending'], status, 'fixture')
      return (await lifecycle.getCycle(deps, c.id))!
    }
    const dir = mkdtempSync(join(tmpdir(), 'codorq-reset-'))
    const path = join(dir, 'source.jsonl')
    const close = async () => { await db.close(); rmSync(dir, { recursive: true, force: true }) }
    return { db, service, workspaceId, agent, binding, deps, run, create, path, close }
  }
  const observed = (h: Awaited<ReturnType<typeof fixture>>, action: 'compact' | 'clear', observedAt: string) => ({
    workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', bindingId: h.binding.id, tmuxPaneId: '%900007',
    family: 'codex', action, observedAt, source: 'native_boundary' as const, nowMs: Date.now()
  })

  test(`${engine.name}: a boundary observed long after it happened still completes the cycle once`, async () => {
    const h = await fixture()
    try {
      const c = await h.create()
      const input = observed(h, 'compact', at(-30 * 60_000 + 1500))
      await h.run('UPDATE context_lifecycle_cycles SET issued_at = ? WHERE id = ?', [at(-30 * 60_000), c.id])
      assert.deepEqual(await lifecycle.reconcileObservedReset(h.deps, input), [c.id])
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.lastOutcome, 'completed:observed_native_boundary')
      assert.deepEqual(await lifecycle.reconcileObservedReset(h.deps, input), [], 'a repeat observation is a no-op')
    } finally { await h.close() }
  })

  test(`${engine.name}: a boundary before the issue or in the future never completes a cycle`, async () => {
    const h = await fixture()
    try {
      const c = await h.create()
      assert.deepEqual(await lifecycle.reconcileObservedReset(h.deps, observed(h, 'compact', at(-5000))), [], 'before issue')
      assert.deepEqual(await lifecycle.reconcileObservedReset(h.deps, observed(h, 'compact', at(60_000))), [], 'future')
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.status, 'awaiting_operator')
    } finally { await h.close() }
  })

  test(`${engine.name}: a compact between issue and acknowledgement completes with the before-checkpoint outcome`, async () => {
    const h = await fixture()
    try {
      const c = await h.create()
      await h.run('UPDATE context_lifecycle_cycles SET acknowledged_at = ? WHERE id = ?', [at(-100), c.id])
      assert.deepEqual(await lifecycle.reconcileObservedReset(h.deps, observed(h, 'compact', at(-500))), [c.id])
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.lastOutcome, 'completed:observed_native_boundary_before_checkpoint')
      const fences = await lifecycle.listObservedResetFences(h.deps, h.workspaceId)
      assert.ok(fences.some(fence => fence.id === c.id), 'the before-checkpoint outcome still fences later usage samples')
    } finally { await h.close() }
  })

  test(`${engine.name}: a clear keeps its rule: a reset before the acknowledgement does not complete it`, async () => {
    const h = await fixture()
    try {
      const c = await h.create('clear')
      await h.run('UPDATE context_lifecycle_cycles SET acknowledged_at = ? WHERE id = ?', [at(-100), c.id])
      assert.deepEqual(await lifecycle.reconcileObservedReset(h.deps, observed(h, 'clear', at(-500))), [])
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.status, 'awaiting_operator')
    } finally { await h.close() }
  })

  test(`${engine.name}: a compact after an awaiting clear's checkpoint supersedes it, never completes it`, async () => {
    const h = await fixture()
    try {
      const c = await h.create('clear')
      await h.run('UPDATE context_lifecycle_cycles SET acknowledged_at = ?, checkpoint_at = ? WHERE id = ?', [at(-900), at(-900), c.id])
      const input = { ...observed(h, 'compact', at(-300)) }
      const { action: _action, source: _source, ...supersede } = input
      assert.deepEqual(await lifecycle.supersedeClearsAfterObservedCompaction(h.deps, supersede), [c.id])
      const after = await lifecycle.getCycle(h.deps, c.id)
      assert.equal(after?.status, 'superseded')
      assert.equal(after?.lastOutcome, 'superseded:compacted_after_checkpoint')
      assert.deepEqual(await lifecycle.supersedeClearsAfterObservedCompaction(h.deps, supersede), [], 'a second observation is a no-op')
      const fence = (await lifecycle.listObservedResetFences(h.deps, h.workspaceId)).find(row => row.id === c.id)
      assert.ok(fence, 'the superseded clear is kept as a reset fence')
      assert.equal(fence?.completedAt, input.observedAt, 'the fence time is the verified boundary, not the supersede time')
    } finally { await h.close() }
  })

  test(`${engine.name}: a compact before the clear's checkpoint, or with no checkpoint, leaves the clear untouched`, async () => {
    const h = await fixture()
    try {
      const withCheckpoint = await h.create('clear')
      await h.run('UPDATE context_lifecycle_cycles SET acknowledged_at = ?, checkpoint_at = ? WHERE id = ?', [at(-100), at(-100), withCheckpoint.id])
      const { action: _a, source: _s, ...before } = observed(h, 'compact', at(-500))
      assert.deepEqual(await lifecycle.supersedeClearsAfterObservedCompaction(h.deps, before), [])
      assert.equal((await lifecycle.getCycle(h.deps, withCheckpoint.id))?.status, 'awaiting_operator')
      await h.run('UPDATE context_lifecycle_cycles SET status = ? WHERE id = ?', ['completed', withCheckpoint.id])
      const noCheckpoint = await h.create('clear')
      assert.equal((await lifecycle.getCycle(h.deps, noCheckpoint.id))?.checkpointAt, undefined)
      const { action: _a2, source: _s2, ...after } = observed(h, 'compact', at(-300))
      assert.deepEqual(await lifecycle.supersedeClearsAfterObservedCompaction(h.deps, after), [], 'no checkpoint recorded')
      assert.equal((await lifecycle.getCycle(h.deps, noCheckpoint.id))?.status, 'awaiting_operator')
    } finally { await h.close() }
  })

  const claudeBoundary = (sessionId: string, observedAt: string) => jsonl({ type: 'system', subtype: 'compact_boundary', sessionId, timestamp: observedAt })
  const nativeCompact = (h: Awaited<ReturnType<typeof fixture>>) => ({
    workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', source: 'native_boundary' as const, action: 'compact' as const, sourcePath: h.path
  })

  test(`${engine.name}: a Claude transcript boundary completes an awaiting compact cycle through the service, once`, async () => {
    const h = await fixture('claude')
    try {
      const c = await h.create()
      writeFileSync(h.path, claudeBoundary('sess-old', at(-300)))
      const first = await h.service.observeContextResetAsync(nativeCompact(h))
      assert.equal(first.ok, true)
      assert.deepEqual(first.completedCycleIds, [c.id])
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.lastOutcome, 'completed:observed_native_boundary')
      const second = await h.service.observeContextResetAsync(nativeCompact(h))
      assert.deepEqual(second.completedCycleIds, [], 'a repeat observation is a no-op')
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.status, 'completed')
    } finally { await h.close() }
  })

  test(`${engine.name}: a Claude boundary after an awaiting clear's checkpoint supersedes it through the service and is not refused`, async () => {
    const h = await fixture('claude')
    try {
      const c = await h.create('clear')
      await h.run('UPDATE context_lifecycle_cycles SET acknowledged_at = ?, checkpoint_at = ? WHERE id = ?', [at(-900), at(-900), c.id])
      writeFileSync(h.path, claudeBoundary('sess-old', at(-300)))
      const result = await h.service.observeContextResetAsync(nativeCompact(h))
      assert.equal(result.ok, true, 'supersede must not surface as reset_event_not_matched_to_cycle')
      assert.deepEqual(result.completedCycleIds, [])
      const after = await lifecycle.getCycle(h.deps, c.id)
      assert.equal(after?.status, 'superseded')
      assert.equal(after?.lastOutcome, 'superseded:compacted_after_checkpoint')
    } finally { await h.close() }
  })

  test(`${engine.name}: a foreign-session Claude boundary or an unsupported family is refused and changes nothing`, async () => {
    const claude = await fixture('claude')
    try {
      const c = await claude.create()
      writeFileSync(claude.path, claudeBoundary('sess-foreign', at(-300)))
      const foreign = await claude.service.observeContextResetAsync(nativeCompact(claude))
      assert.equal(foreign.ok, false)
      assert.equal(foreign.reason, 'missing_explicit_compact_boundary')
      assert.equal((await lifecycle.getCycle(claude.deps, c.id))?.status, 'awaiting_operator')
    } finally { await claude.close() }
    const other = await fixture('antigravity')
    try {
      const c = await other.create()
      writeFileSync(other.path, claudeBoundary('sess-old', at(-300)))
      const refused = await other.service.observeContextResetAsync(nativeCompact(other))
      assert.equal(refused.ok, false)
      assert.equal(refused.reason, 'unsupported_native_reset')
      assert.equal((await lifecycle.getCycle(other.deps, c.id))?.status, 'awaiting_operator')
    } finally { await other.close() }
  })
}

test('a clear superseded by an observed compaction fences earlier usage and permits a genuinely later threshold warning', async () => {
  const now = Date.now()
  const resetAt = new Date(now - 1000).toISOString()
  const reset = { id: 'reset', agentId: 'agent', bindingId: 'binding', sessionId: 'session', family: 'codex', action: 'clear' as const, status: 'superseded', pct: 88, issuedAt: new Date(now - 2000).toISOString(), completedAt: resetAt, lastOutcome: 'superseded:compacted_after_checkpoint' }
  const delivered: string[] = []
  const times = new Map()
  let clock = now
  const deps = {
    now: () => clock, getLastDirective: (id: string) => times.get(id), setLastDirective: (id: string, value: unknown) => { times.set(id, value) },
    recordCompactDirectiveEventAsync: async () => {}, injectCompactDirectiveAsync: async ({ prompt }: { prompt: string }) => { delivered.push(prompt); return { ok: true } },
    lifecycle: { openCycles: [reset], createCycleAsync: async (input: object) => ({ ...reset, ...input, id: 'new-cycle', status: 'pending', issuedAt: new Date(clock).toISOString() }), markDeliveredAsync: async () => {}, supersedeAsync: async () => {}, recordOutcomeAsync: async () => {} }
  }
  const input = (pct: number, sourceEventAt?: string) => ({
    workspace: { id: 'ws', metadata: { contextPolicy: { mode: 'advisory', cooldownMinutes: 20 } } },
    agents: [{ id: 'agent', family: 'codex', status: 'active' }],
    bindings: [{ id: 'binding', agentId: 'agent', sessionId: 'session', status: 'live', contextUsage: { pct, source: 'codex-rollout', measuredAt: new Date(clock).toISOString(), sourceEventAt } }]
  })
  const evaluate = (pct: number, sourceEventAt?: string) => evaluateAndInjectContextPolicyAsync(deps as never, input(pct, sourceEventAt) as never)
  for (const sample of [undefined, 'invalid', new Date(now - 5000).toISOString(), resetAt, new Date(now + 5000).toISOString()]) await evaluate(88, sample)
  assert.equal(delivered.length, 0)
  await evaluate(7, new Date(now).toISOString())
  await evaluate(88, new Date(now).toISOString())
  assert.equal(delivered.length, 0, 'normal cooldown is retained')
  clock += 21 * 60_000
  await evaluate(88, new Date(clock).toISOString())
  assert.equal(delivered.length, 1)
  assert.match(delivered[0], /^codorq-compact:/)
  await evaluate(88, new Date(clock).toISOString())
  assert.equal(delivered.length, 1, 'no warning storm')
  assert.ok(!delivered.some(text => text === '/compact' || text === '/clear'), 'advisory never executes slash commands')
})
